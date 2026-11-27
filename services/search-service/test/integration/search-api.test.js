// Part 19.3 — the QUERY side of the catalogue: events → indexer → read model → GET /search.
// The read model is filled only through the real indexer (the write path of the read model);
// the API never sees product-service or inventory-service.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createEvent } from '@shopflow/messaging';
import { makeSearchIndexer } from '../../src/application/search-indexer.js';
import { makeSearchProducts } from '../../src/application/search-products.js';
import { createHttpApp } from '../../src/adapters/http/app.js';
import { createInMemorySearchStore } from '../../src/adapters/store/in-memory-store.js';
import { createMongoSearchStore } from '../../src/adapters/store/mongo-store.js';

const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
const MONGO_URL = process.env.MONGO_URL;
const ev = (type, payload, aggregateId) => createEvent({
  id: randomUUID(), type, occurredAt: new Date().toISOString(), producer: type.startsWith('Stock') ? 'inventory-service' : 'product-service',
  correlationId: 'c', aggregateType: 'X', aggregateId, payload,
});
const product = (productId, name, categoryPath, prices, { published = true, version = 1 } = {}) => ev('ProductCreated', {
  productId, name, categoryPath, published, version,
  variants: prices.map((priceMinor, i) => ({ sku: `${productId}-${i}`, label: `v${i}`, priceMinor, currency: 'EUR' })),
}, productId);
const stock = (productId, sku, available, stockVersion = 1) => ev('StockLevelChanged', { sku, productId, onHand: available, available, stockVersion }, sku);

const stores = [['in-memory', async () => ({ store: createInMemorySearchStore(), close: async () => {} })]];
if (MONGO_URL) {
  stores.push(['mongodb', async () => {
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`search_api_test_${process.pid}`);
    const store = createMongoSearchStore(db);
    await store.init();
    return { store, close: async () => { await db.dropDatabase(); await client.close(); } };
  }]);
}

describe.each(stores)('GET /search on the %s read model', (_name, make) => {
  let s;
  let app;
  beforeAll(async () => {
    s = await make();
    const index = makeSearchIndexer({ store: s.store, logger: silent });
    for (const e of [
      product('p1', 'Blue Ceramic Mug', ['kitchen', 'mugs'], [899, 999]),
      product('p2', 'Red Mug', ['kitchen', 'mugs'], [1299]),
      product('p3', 'Mug Rack', ['kitchen', 'storage'], [2499]),
      product('p4', 'Coffee Poster', ['decor'], [1999]),
      product('p5', 'Secret Mug', ['kitchen', 'mugs'], [499], { published: false }),
      stock('p1', 'p1-0', 3), stock('p2', 'p2-0', 0), stock('p3', 'p3-0', 7),
    ]) await index(e);
    app = createHttpApp({ logger: silent, searchProducts: makeSearchProducts({ store: s.store }), readiness: async () => true });
  });
  afterAll(async () => { await s.close(); });
  const search = (query) => request(app).get('/search').query(query);

  it('finds by words in the name, cheapest first; unpublished products never appear', async () => {
    const res = await search({ q: 'mug' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(res.body.items.map((i) => [i.productId, i.minPriceMinor])).toEqual([['p1', 899], ['p2', 1299], ['p3', 2499]]);
    expect(res.body.items[0]).toMatchObject({ name: 'Blue Ceramic Mug', inStock: true, productVersion: 1, currency: 'EUR' });
  });

  it('filters by category prefix, max price and stock — the joined answer no single write model has', async () => {
    expect((await search({ category: 'kitchen/mugs' })).body.items.map((i) => i.productId)).toEqual(['p1', 'p2']);
    expect((await search({ category: 'kitchen', maxPrice: 1300 })).body.items.map((i) => i.productId)).toEqual(['p1', 'p2']);
    expect((await search({ q: 'mug', inStock: 'true' })).body.items.map((i) => i.productId)).toEqual(['p1', 'p3']);
  });

  it('supports a price range and both sort directions', async () => {
    expect((await search({ q: 'mug', minPrice: 1000, maxPrice: 2500 })).body.items.map((i) => i.productId)).toEqual(['p2', 'p3']);
    const first = await search({ category: 'kitchen', sort: 'price_desc', limit: 2 });
    expect(first.body.items.map((i) => i.productId)).toEqual(['p3', 'p2']);
    const second = await search({ category: 'kitchen', sort: 'price_desc', limit: 2, cursor: first.body.nextCursor });
    expect(second.body.items.map((i) => i.productId)).toEqual(['p1']);
  });

  it('pages with an opaque keyset cursor', async () => {
    const first = await search({ category: 'kitchen', limit: 2 });
    expect(first.body.items.map((i) => i.productId)).toEqual(['p1', 'p2']);
    const second = await search({ category: 'kitchen', limit: 2, cursor: first.body.nextCursor });
    expect(second.body.items.map((i) => i.productId)).toEqual(['p3']);
    expect(second.body.nextCursor).toBeNull();
  });

  it('rejects malformed queries with 400 problem+json', async () => {
    expect((await search({ limit: 500 })).status).toBe(400);
    expect((await search({ cursor: 'garbage' })).status).toBe(400);
    expect((await search({ category: 'Kitchen; DROP' })).status).toBe(400);
    expect((await search({ sort: 'price' })).status).toBe(400);
    expect((await search({ minPrice: 2000, maxPrice: 1000 })).status).toBe(400);
    const asc = await search({ category: 'kitchen', limit: 1 });
    expect((await search({ category: 'kitchen', limit: 1, sort: 'price_desc', cursor: asc.body.nextCursor })).status).toBe(400);
  });

  it('is eventually consistent: a price change shows up only once the indexer has seen it', async () => {
    const index = makeSearchIndexer({ store: s.store, logger: silent });
    const before = (await search({ q: 'red mug' })).body.items[0];
    expect(before).toMatchObject({ minPriceMinor: 1299, productVersion: 1 });
    // as product-service publishes a price change: ProductUpdated (full state) + ProductPriceChanged, same version
    // (Part 38.16: search takes the price from ProductUpdated and ignores the delta)
    const updated = { ...product('p2', before.name, before.categoryPath, [999], { version: 2 }), eventType: 'ProductUpdated' };
    const changed = ev('ProductPriceChanged', { productId: 'p2', sku: 'p2-0', oldPriceMinor: 1299, newPriceMinor: 999, currency: 'EUR', version: 2 }, 'p2');
    expect((await search({ q: 'red mug' })).body.items[0].minPriceMinor).toBe(1299);   // written, not yet indexed
    await index(updated);
    await index(changed);
    expect((await search({ q: 'red mug' })).body.items[0]).toMatchObject({ minPriceMinor: 999, productVersion: 2 });
  });
});
