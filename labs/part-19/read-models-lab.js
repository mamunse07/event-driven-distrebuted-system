#!/usr/bin/env node
/**
 * Part 19 lab — when does a read model pay, and what does it cost?
 *
 *   1. ORDER-SERVICE'S WRITE MODEL AT SCALE (its real migrations, 200 000 orders, 20 000 customers):
 *        a. "my orders", first page                  — the query the write model was designed for
 *        b. "units and revenue of SKU X, last 30 days, confirmed orders" — a query it was not
 *      for (b) three answers: as is · + an index on order_lines(sku) · a pre-aggregated read model
 *
 *   2. THE PRICE OF AN ASYNCHRONOUS READ MODEL: order commit → outbox publisher (Part 17) → Kafka
 *      → projection → read table. 200 checkouts; right after each commit the "client" reads the
 *      read model once (and the write model once). How often is its own order missing, and how far behind is the model?
 *
 *   KAFKA_BROKERS=127.0.0.1:9092 ADMIN_DATABASE_URL=… node labs/part-19/read-models-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createKafka, createEventConsumer, createOutboxRunners, createEvent, toOutboxMessage, createPgOutbox,
} from '@shopflow/messaging';
import { migrate } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { createOrderRepository } from '../../services/order-service/src/adapters/persistence/order.repository.js';

const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const urlFor = (db) => ADMIN_URL.replace(/\/[^/]*$/, `/${db}`);
const quiet = { info() {}, warn() {}, error() {}, debug() {}, fatal() {}, child() { return quiet; } };
const W = `lab19_write_${process.pid}`;
const R = `lab19_read_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${W}`);
await admin.query(`CREATE DATABASE ${R}`);
await migrate(urlFor(W), quiet);                              // order-service's real schema
const write = new pg.Pool({ connectionString: urlFor(W), max: 10 });
const read = new pg.Pool({ connectionString: urlFor(R), max: 10 });
const ADDRESS = { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' };
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const ms = (x) => +x.toFixed(2);
async function timed(n, fn) { const t = []; for (let i = 0; i < n; i += 1) { const s = performance.now(); await fn(i); t.push(performance.now() - s); } return t; }

// ---------------------------------------------------------------- 1. data
console.log('loading 200 000 orders …');
await write.query(`
  INSERT INTO orders (id, customer_id, currency, status, total_minor, shipping_address, created_at)
  SELECT 'ord_' || g, 'usr_' || (g % 20000), 'EUR',
         (ARRAY['CONFIRMED','CONFIRMED','CONFIRMED','CANCELLED','AWAITING_PAYMENT'])[1 + g % 5],
         0, '{"recipientName":"A B","line1":"Street 1","postalCode":"10115","city":"Berlin","countryCode":"DE"}'::jsonb, now() - (g % 90) * interval '1 day' - (g % 1440) * interval '1 minute'
    FROM generate_series(1, 200000) g`);
await write.query(`
  INSERT INTO order_lines (order_id, sku, product_name, unit_price_minor, quantity)
  SELECT 'ord_' || g, 'SKU-' || lpad(((g * 7 + k * 13) % 500)::text, 4, '0'), 'Product', 500 + (g % 50) * 100, 1 + (g + k) % 3
    FROM generate_series(1, 200000) g, generate_series(0, (g % 3)) k`);
await write.query('ANALYZE');
const { rows: [{ lines }] } = await write.query('SELECT count(*)::int AS lines FROM order_lines');

const repo = createOrderRepository(write);
const myOrders = await timed(200, (i) => repo.listByCustomer(`usr_${(i * 97) % 20000}`, { limit: 20 }));

const SKU_QUERY = `
  SELECT sum(l.quantity)::int AS units, sum(l.quantity * l.unit_price_minor)::bigint AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
   WHERE l.sku = $1 AND o.status = 'CONFIRMED' AND o.created_at > now() - interval '30 days'`;
const sku = (i) => `SKU-${String((i * 37) % 500).padStart(4, '0')}`;
const asIs = await timed(20, (i) => write.query(SKU_QUERY, [sku(i)]));

const t0 = performance.now();
await write.query('CREATE INDEX order_lines_sku_idx ON order_lines (sku)');
const indexBuildMs = performance.now() - t0;
await write.query('ANALYZE order_lines');
const withIndex = await timed(20, (i) => write.query(SKU_QUERY, [sku(i)]));
// write cost of the extra index: 2 000 single-line inserts with and without it
const insertLines = (tag) => timed(2_000, (i) => write.query(
  "INSERT INTO order_lines (order_id, sku, product_name, unit_price_minor, quantity) VALUES ('ord_' || ($1::int), $2, 'x', 1, 1)", [1 + i, `NEW-${tag}-${i}`]));
const insertWithIdx = await insertLines('a');
await write.query('DROP INDEX order_lines_sku_idx');
const insertNoIdx = await insertLines('b');

// the read model: what a projection of OrderConfirmed events would maintain, one row per sku and day
await read.query(`CREATE TABLE sku_sales_daily (sku TEXT, day DATE, units INT NOT NULL, revenue BIGINT NOT NULL, PRIMARY KEY (sku, day))`);
const { rows: daily } = await write.query(`
  SELECT l.sku, o.created_at::date AS day, sum(l.quantity)::int AS units, sum(l.quantity * l.unit_price_minor)::bigint AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id WHERE o.status = 'CONFIRMED' GROUP BY 1, 2`);
for (let i = 0; i < daily.length; i += 1000) {
  const chunk = daily.slice(i, i + 1000);
  await read.query('INSERT INTO sku_sales_daily SELECT * FROM unnest($1::text[], $2::date[], $3::int[], $4::bigint[])',
    [chunk.map((d) => d.sku), chunk.map((d) => d.day), chunk.map((d) => d.units), chunk.map((d) => d.revenue)]);
}
await read.query('ANALYZE');
const readModel = await timed(20, (i) => read.query(
  "SELECT sum(units)::int AS units, sum(revenue)::bigint AS revenue FROM sku_sales_daily WHERE sku = $1 AND day > current_date - 30", [sku(i)]));

console.log(`\n1. order-service write model: 200 000 orders, ${lines} lines, 20 000 customers`);
console.table([
  { query: 'a. my orders, first page (write model, as designed)', 'p50 ms': ms(pct(myOrders, 0.5)), 'p99 ms': ms(pct(myOrders, 0.99)) },
  { query: 'b. SKU sales 30 d — write model as is', 'p50 ms': ms(pct(asIs, 0.5)), 'p99 ms': ms(pct(asIs, 0.99)) },
  { query: 'b. … + index on order_lines(sku)', 'p50 ms': ms(pct(withIndex, 0.5)), 'p99 ms': ms(pct(withIndex, 0.99)) },
  { query: 'b. … read model sku_sales_daily', 'p50 ms': ms(pct(readModel, 0.5)), 'p99 ms': ms(pct(readModel, 0.99)) },
]);
console.log(`   index build ${Math.round(indexBuildMs)} ms · line INSERT p50 ${ms(pct(insertNoIdx, 0.5))} ms without / ${ms(pct(insertWithIdx, 0.5))} ms with the extra index · read model rows ${daily.length}`);

// ---------------------------------------------------------------- 2. asynchronous read model
const topic = `lab.order-events-${process.pid}.v1`;
const kafka = createKafka({ brokers, clientId: 'lab19', logger: quiet });
const kAdmin = kafka.admin();
await kAdmin.connect();
await kAdmin.createTopics({ topics: [{ topic, numPartitions: 3, replicationFactor: Math.min(3, brokers.length) }] });
await read.query('CREATE TABLE order_summary_view (order_id TEXT PRIMARY KEY, customer_id TEXT, total BIGINT, projected_at TIMESTAMPTZ DEFAULT clock_timestamp())');
const visibleAt = new Map();
const projection = createEventConsumer({
  kafka, groupId: `lab19-${process.pid}`, topics: [topic], logger: quiet,
  handle: async (e) => {
    await read.query('INSERT INTO order_summary_view (order_id, customer_id, total) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [e.payload.orderId, e.payload.customerId, e.payload.totalAmount]);
    visibleAt.set(e.payload.orderId, performance.now());
  },
});
await projection.start();
const outbox = createOutboxRunners({ pool: write, service: 'lab19', kafka, logger: quiet });
for (const r of outbox.runners) await r.start();
const writer = createPgOutbox();
await sleep(2_000);                                       // consumer joined, publisher is leader

const committedAt = new Map();
let missed = 0;
let missedWrite = 0;
for (let i = 0; i < 200; i += 1) {
  const orderId = `ord_new_${i}`;
  const c = await write.connect();
  await c.query('BEGIN');
  await c.query("INSERT INTO orders (id, customer_id, currency, status, total_minor, shipping_address, created_at) VALUES ($1, 'usr_1', 'EUR', 'PENDING', 4897, $2, now())", [orderId, ADDRESS]);
  await writer.add(c, [toOutboxMessage(createEvent({
    id: randomUUID(), type: 'OrderCreated', occurredAt: new Date().toISOString(), producer: 'order-service', aggregateType: 'Order',
    aggregateId: orderId, correlationId: 'c', payload: { orderId, customerId: 'usr_1', totalAmount: 4897 },
  }), { destination: topic, routingKey: orderId })]);
  await c.query('COMMIT');
  c.release();
  committedAt.set(orderId, performance.now());
  // the client's very next request (e.g. GET /orders/:id served from the read model)
  const { rowCount } = await read.query('SELECT 1 FROM order_summary_view WHERE order_id = $1', [orderId]);
  if (rowCount === 0) missed += 1;
  if ((await write.query('SELECT 1 FROM orders WHERE id = $1', [orderId])).rowCount === 0) missedWrite += 1;
  await sleep(Math.random() * 20);
}
while (visibleAt.size < 200) await sleep(20);
const lags = [...committedAt].map(([id, t]) => visibleAt.get(id) - t);
console.log('\n2. Asynchronous read model: commit → outbox publisher → Kafka → projection → read table (200 checkouts)');
console.table([{
  'own order missing on the next read': `${missed} / 200`,
  'lag p50 ms': Math.round(pct(lags, 0.5)), 'lag p99 ms': Math.round(pct(lags, 0.99)), 'lag max ms': Math.round(Math.max(...lags)),
  'own order missing on the write model': `${missedWrite} / 200`,
}]);

for (const r of [...outbox.runners].reverse()) await r.stop();
await projection.stop();
await kAdmin.deleteTopics({ topics: [topic] }).catch(() => {});
await kAdmin.disconnect();
await write.end();
await read.end();
await admin.query(`DROP DATABASE ${W}`);
await admin.query(`DROP DATABASE ${R}`);
await admin.end();
