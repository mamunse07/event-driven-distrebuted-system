#!/usr/bin/env node
/**
 * Part 38.16 lab — every ORDER in which one product's events can reach search-service, and whether the search
 * document still comes out right.
 *
 * Kafka keeps one key's events in order inside a partition — until a consumer with RETRY TOPICS (search-service,
 * Part 12) parks one of them: the record goes to retry-1 and the NEXT records of that key are handled before it.
 * A DLT replay does the same, days later. So the projection must give the same result for any order of arrival.
 *
 * Events of product prd_1 exactly as product-service writes them (product.service.js) and of its SKU:
 *   ProductCreated v1 (19.99, unpublished) · ProductUpdated v2 (17.99, full state) + ProductPriceChanged v2 (the
 *   same update, as a delta) · ProductPublished v3 (a delta) · StockLevelChanged stockVersion 1 (5) · 2 (3)
 * Expected: searchable, minPrice 1799, 3 available. All 6! = 720 orders are applied through the REAL indexer
 * (makeSearchIndexer + the in-memory store); an event whose handler THROWS is retried after the others, like a
 * retry topic would (up to 5 rounds), then counts as dead-lettered.
 *
 *   node labs/part-38/out-of-order-lab.js [--json out.json]
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { makeSearchIndexer } from '../../services/search-service/src/application/search-indexer.js';
import { createInMemorySearchStore } from '../../services/search-service/src/adapters/store/in-memory-store.js';

const { values: opts } = parseArgs({ options: { json: { type: 'string' } } });
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const ev = (eventType, payload) => ({ eventId: `${eventType}-${payload.version ?? payload.stockVersion}`, eventType, occurredAt: new Date().toISOString(), payload });
const variant = (priceMinor) => [{ sku: 'MUG-BLUE', label: 'Blue', priceMinor, currency: 'EUR' }];
const EVENTS = [
  ev('ProductCreated', { productId: 'prd_1', name: 'Mug', categoryPath: ['kitchen'], published: false, variants: variant(1999), version: 1 }),
  ev('ProductUpdated', { productId: 'prd_1', name: 'Mug', categoryPath: ['kitchen'], published: false, variants: variant(1799), version: 2 }),
  { ...ev('ProductPriceChanged', { productId: 'prd_1', sku: 'MUG-BLUE', oldPriceMinor: 1999, newPriceMinor: 1799, currency: 'EUR', version: 2 }), eventId: 'ProductPriceChanged-2' },
  ev('ProductPublished', { productId: 'prd_1', version: 3 }),
  ev('StockLevelChanged', { productId: 'prd_1', sku: 'MUG-BLUE', available: 5, stockVersion: 1 }),
  ev('StockLevelChanged', { productId: 'prd_1', sku: 'MUG-BLUE', available: 3, stockVersion: 2 }),
];
const permutations = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));

const results = [];
for (const order of permutations(EVENTS)) {
  const store = createInMemorySearchStore();
  const index = makeSearchIndexer({ store, logger: quiet });
  let queue = order;
  let retried = 0;
  for (let round = 0; round < 5 && queue.length; round += 1) {
    const failed = [];
    for (const e of queue) { try { await index(e); } catch { failed.push(e); } }
    retried += failed.length;
    queue = failed;
  }
  const doc = (await store.getSearchDoc('prd_1'))?.doc;
  const ok = doc?.searchable === true && doc.minPriceMinor === 1799 && doc.variants[0].available === 3;
  results.push({ order: order.map((e) => e.eventId).join(' → '), ok, retried, deadLettered: queue.length, got: doc ? { searchable: doc.searchable, minPriceMinor: doc.minPriceMinor, available: doc.variants[0].available } : null });
}
const wrong = results.filter((r) => !r.ok);
console.log(`${results.length} arrival orders · ${results.length - wrong.length} converge · ${wrong.length} end WRONG`);
const shapes = new Map();
for (const r of wrong) shapes.set(JSON.stringify(r.got), (shapes.get(JSON.stringify(r.got)) ?? 0) + 1);
for (const [got, n] of shapes) console.log(`  ${String(n).padStart(3)}× final document ${got}`);
if (wrong[0]) console.log(`  e.g. ${wrong[0].order}`);
const retriedTotal = results.reduce((s, r) => s + r.retried, 0);
console.log(`  handler retries (an event that arrived before its base, retried later): ${retriedTotal}; dead-lettered: ${results.reduce((s, r) => s + r.deadLettered, 0)}`);
if (opts.json) writeFileSync(opts.json, JSON.stringify({ total: results.length, wrong: wrong.length, shapes: Object.fromEntries(shapes), retriedTotal, examples: wrong.slice(0, 5) }, null, 2));
