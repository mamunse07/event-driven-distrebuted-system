import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createEvent, createKafka, createEventProducer, createEventConsumer, ensureTopics, consumerLag,
} from '@shopflow/messaging';
import { makeSearchIndexer } from '../../src/application/search-indexer.js';
import { createInMemorySearchStore } from '../../src/adapters/store/in-memory-store.js';
import { createMongoSearchStore } from '../../src/adapters/store/mongo-store.js';
import { SEARCH_TOPICS } from '../../src/config.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const BROKERS = process.env.KAFKA_BROKERS?.split(',');
const MONGO_URL = process.env.MONGO_URL;

const product = (productId, version, extra = {}) => createEvent({
  id: randomUUID(), type: extra.type ?? 'ProductCreated', occurredAt: new Date().toISOString(), producer: 'product-service',
  correlationId: 'c', aggregateType: 'Product', aggregateId: productId,
  payload: {
    productId, name: 'Mug', categoryPath: ['kitchen'], published: true, version,
    variants: [{ sku: `${productId}-BLUE`, label: 'Blue', priceMinor: 45000, currency: 'EUR' }, { sku: `${productId}-RED`, label: 'Red', priceMinor: 47000, currency: 'EUR' }],
  },
});
const stock = (productId, sku, available, stockVersion) => createEvent({
  id: randomUUID(), type: 'StockLevelChanged', occurredAt: new Date().toISOString(), producer: 'inventory-service',
  correlationId: 'c', aggregateType: 'StockItem', aggregateId: sku,
  payload: { sku, productId, onHand: available, available, stockVersion },
});

// ---- the same contract for every store adapter ----
const stores = [['in-memory', async () => ({ store: createInMemorySearchStore(), close: async () => {} })]];
if (MONGO_URL) {
  stores.push(['mongodb', async () => {
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`search_test_${process.pid}`);
    const store = createMongoSearchStore(db);
    await store.init();
    return { store, close: async () => { await db.dropDatabase(); await client.close(); } };
  }]);
}

describe.each(stores)('search store contract: %s', (_name, make) => {
  let s;
  beforeAll(async () => { s = await make(); });
  afterAll(async () => { await s.close(); });

  it('keeps only the newest side versions', async () => {
    await s.store.putStock({ sku: 'A', productId: 'p', available: 5, stockVersion: 2 });
    await s.store.putStock({ sku: 'A', productId: 'p', available: 9, stockVersion: 1 });   // stale
    expect((await s.store.getStock('A')).available).toBe(5);
  });

  it('search document write is compare-and-set', async () => {
    expect(await s.store.putSearchDoc('p1', { _id: 'p1', name: 'x' }, null)).toBe(true);
    expect(await s.store.putSearchDoc('p1', { _id: 'p1', name: 'y' }, null)).toBe(false);   // exists already
    const { rev } = await s.store.getSearchDoc('p1');
    expect(await s.store.putSearchDoc('p1', { _id: 'p1', name: 'z' }, rev)).toBe(true);
    expect(await s.store.putSearchDoc('p1', { _id: 'p1', name: 'w' }, rev)).toBe(false);    // stale rev
    expect((await s.store.getSearchDoc('p1')).doc.name).toBe('z');
  });
});

describe('search indexer', () => {
  it('stock before product: nothing shown, then a complete document once the product arrives', async () => {
    const store = createInMemorySearchStore();
    const index = makeSearchIndexer({ store, logger: silent });
    expect(await index(stock('prd_1', 'prd_1-BLUE', 3, 1))).toEqual({ outcome: 'waiting-for-product' });
    expect(await index(product('prd_1', 1))).toEqual({ outcome: 'written' });
    const { doc } = await store.getSearchDoc('prd_1');
    expect(doc).toMatchObject({ inStock: true, minPriceMinor: 45000, searchable: true });
    expect(await index(product('prd_1', 1))).toEqual({ outcome: 'stale-or-duplicate+written' });
  });

  it('crash after the side write, before the document: the redelivery still rebuilds the document', async () => {
    const store = createInMemorySearchStore();
    const index = makeSearchIndexer({ store, logger: silent });
    await index(product('prd_3', 1));
    const update = product('prd_3', 2, { type: 'ProductUpdated' });
    update.payload.variants[0].priceMinor = 39000;
    const crashing = { ...store, putSearchDoc: async () => { throw new Error('process killed'); } };
    await expect(makeSearchIndexer({ store: crashing, logger: silent })(update)).rejects.toThrow('process killed');
    expect((await store.getSearchDoc('prd_3')).doc.minPriceMinor).toBe(45000);   // side new, document old
    await index(update);                                                            // redelivery
    expect((await store.getSearchDoc('prd_3')).doc.minPriceMinor).toBe(39000);
  });

  it('a concurrent writer between read and write is detected; the document ends with BOTH newest sides', async () => {
    let racer;
    const store = createInMemorySearchStore({ beforeCas: async () => { const r = racer; racer = null; await r?.(); } });
    const index = makeSearchIndexer({ store, logger: silent });
    await index(product('prd_2', 1));
    // While the price update computes its document, a stock update for another SKU lands and writes first.
    racer = () => index(stock('prd_2', 'prd_2-RED', 7, 1));
    await index(product('prd_2', 2, { type: 'ProductUpdated' }));
    const { doc, rev } = await store.getSearchDoc('prd_2');
    expect(doc.variants.find((v) => v.sku === 'prd_2-RED').available).toBe(7);  // stock not lost
    expect(rev).toBe(3);                                                         // 1 + racer + retried write
  });
});

describe.skipIf(!BROKERS)('through Kafka (needs KAFKA_BROKERS)', { timeout: 90_000 }, () => {
  it('two topics, four partitions in parallel, one consistent document per product', async () => {
    const kafka = createKafka({ brokers: BROKERS, clientId: 'search-test', logger: silent });
    const admin = kafka.admin();
    await admin.connect();
    await ensureTopics(admin, { names: SEARCH_TOPICS, replicationFactor: BROKERS.length >= 3 ? 3 : 1 });
    const producer = createEventProducer({ kafka, logger: silent });
    await producer.start();
    const run = randomUUID().slice(0, 6);
    const ids = Array.from({ length: 20 }, (_, i) => `prd_${run}_${i}`);
    await producer.send(ids.flatMap((id) => [
      { topic: 'inventory.stock-events.v1', key: `${id}-RED`, envelope: stock(id, `${id}-RED`, 2, 1) },
      { topic: 'catalog.product-events.v1', key: id, envelope: product(id, 1) },
      { topic: 'inventory.stock-events.v1', key: `${id}-BLUE`, envelope: stock(id, `${id}-BLUE`, 4, 1) },
      { topic: 'inventory.stock-events.v1', key: `${id}-BLUE`, envelope: stock(id, `${id}-BLUE`, 0, 2) },
    ]));

    const store = createInMemorySearchStore();
    const groupId = `search-test-${run}`;
    const consumer = createEventConsumer({
      kafka, groupId, topics: SEARCH_TOPICS, logger: silent, concurrency: 4,
      handle: makeSearchIndexer({ store, logger: silent }),
    });
    await consumer.start();
    const start = Date.now();
    while ((await consumerLag(admin, { groupId, topics: SEARCH_TOPICS })).total > 0) {
      if (Date.now() - start > 40_000) throw new Error('lag never reached 0');
      await sleep(100);
    }
    await consumer.stop();
    for (const id of ids) {
      const { doc } = await store.getSearchDoc(id);
      expect(doc.variants.map((v) => [v.sku.split('-').pop(), v.available])).toEqual([['BLUE', 0], ['RED', 2]]);
      expect(doc.inStock).toBe(true);
    }
    await producer.stop();
    await admin.disconnect();
  });
});
