#!/usr/bin/env node
/**
 * Part 27.1 lab — find the slow queries the honest way: real data volumes, the real code paths,
 * and pg_stat_statements to say where the time went. Then EXPLAIN the worst ones.
 *
 * order-service's real migrations, seeded like ~6 months of ShopFlow:
 *   500 000 orders (100 000 customers), ~1 M order lines, 500 000 sagas (2 000 still waiting),
 *   1.5 M timeline entries, 300 000 idempotency keys, 1 M inbox rows,
 *   2 M outbox rows (7 days kept; 1 000 pending, 50 parked)
 * Workload, through the service's own use cases and package functions:
 *   200 checkouts, 1 000 order-list pages, 500 order reads, 500 timelines, 20 saga-timeout ticks,
 *   300 outbox-backlog reads (every worker's /health/ready), one run of each purge job.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-27/index-lab.js
 * Needs shared_preload_libraries = 'pg_stat_statements' (ALTER SYSTEM, then restart PostgreSQL).
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { outboxBacklog, purgePublishedOutbox, purgeProcessedMessages } from '@shopflow/messaging';
import { loadConfig } from '../../services/order-service/src/config.js';
import { buildContainer } from '../../services/order-service/src/container.js';
import { migrate } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { purgeExpiredIdempotencyKeys } from '../../services/order-service/src/adapters/persistence/idempotency.repository.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = process.env.INDEX_LAB_DB ?? `index_lab_${process.pid}`;
const KEEP = Boolean(process.env.INDEX_LAB_DB);               // reuse a seeded database between runs
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const t = async (label, fn) => { const s = performance.now(); await fn(); console.error(`  ${label}: ${Math.round(performance.now() - s)} ms`); };

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
const exists = (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB])).rowCount > 0;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
if (!exists) {
  await admin.query(`CREATE DATABASE ${DB}`);
  await migrate(DATABASE_URL, quiet);
  await seed();
}
await migrate(DATABASE_URL, quiet);                         // a kept database gets new migrations too

async function seed() {
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  console.error('seeding …');
  await t('orders', () => db.query(`
    INSERT INTO orders (id, customer_id, currency, status, total_minor, shipping_address, version, created_at, updated_at)
    SELECT 'ord_' || lpad(i::text, 8, '0'), 'usr_' || (i % 100000), 'EUR',
           CASE WHEN i % 20 = 0 THEN 'PENDING' WHEN i % 7 = 0 THEN 'CANCELLED' ELSE 'CONFIRMED' END,
           1999 * (1 + i % 5), '{"recipientName":"A B","line1":"Street 1","postalCode":"10115","city":"Berlin","countryCode":"DE"}', 2,
           now() - (i % 180) * interval '1 day' - (i % 86400) * interval '1 second', now()
      FROM generate_series(1, 500000) i`));
  await t('order_lines', () => db.query(`
    INSERT INTO order_lines (order_id, sku, product_name, unit_price_minor, quantity)
    SELECT o.id, 'SKU-' || ((substr(o.id, 5)::int * 7 + k) % 5000), 'Product', 1999, 1
      FROM orders o, generate_series(1, 2) k WHERE k = 1 OR substr(o.id, 5)::int % 2 = 0`));
  await t('checkout_sagas', () => db.query(`
    INSERT INTO checkout_sagas (order_id, awaiting, deadline_at, correlation_id)
    SELECT id, CASE WHEN n <= 2000 THEN 'PAYMENT' END, CASE WHEN n <= 2000 THEN now() + interval '10 minutes' END, 'corr'
      FROM (SELECT id, row_number() OVER () AS n FROM orders) x`));
  await t('order_timeline', () => db.query(`
    INSERT INTO order_timeline (order_id, status, occurred_at)
    SELECT o.id, s, o.created_at FROM orders o, unnest(ARRAY['PENDING', 'CONFIRMED', 'SHIPPED']) s`));
  await t('idempotency_keys', () => db.query(`
    INSERT INTO idempotency_keys (customer_id, idempotency_key, request_hash, order_id, created_at, expires_at)
    SELECT customer_id, gen_random_uuid()::text, 'h', id, created_at, created_at + interval '24 hours'
      FROM orders WHERE substr(id, 5)::int <= 300000`));
  await t('processed_messages', () => db.query(`
    INSERT INTO processed_messages (consumer, message_id, message_type, processed_at)
    SELECT 'order-service', gen_random_uuid()::text, 'InventoryReserved', now() - (i % 20) * interval '1 day'
      FROM generate_series(1, 1000000) i`));
  await t('outbox', () => db.query(`
    INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope, created_at, published_at, failed_at)
    SELECT gen_random_uuid(), 'event', 'ordering.order-events.v1', 'ord_' || i, 'OrderCreated', '{"v":1}',
           now() - (i % 604800) * interval '1 second' - interval '1 hour',
           CASE WHEN i > 1050 THEN now() - (i % 604800) * interval '1 second' END,
           CASE WHEN i <= 50 THEN now() END
      FROM generate_series(1, 2000000) i`));
  await t('VACUUM ANALYZE', () => db.query('VACUUM ANALYZE'));
  await db.end();
}
// a migration that adds an index needs statistics for it
{ const db = new pg.Client({ connectionString: DATABASE_URL }); await db.connect(); await db.query('ANALYZE outbox'); await db.end(); }

// ---------------------------------------------------------------- the workload, through the real code
const auth = { jwks: {} };
const fakeCatalog = { async getPricesForSkus(skus) { return new Map(skus.map((s) => [s, { name: s, priceMinor: 1999, currency: 'EUR' }])); } };
const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL, PRODUCT_SERVICE_URL: 'http://unused.local', JWT_ISSUER: 'i', JWT_AUDIENCE: 'a', JWKS_URL: 'http://unused.local/jwks' });
const c = buildContainer(config, { logger: quiet, catalog: fakeCatalog, jwks: auth.jwks });
const ctx = { requestId: 'lab', correlationId: 'lab' };
const customer = (i) => ({ subject: `usr_${i}`, roles: ['customer'] });
await c.pool.query('SELECT pg_stat_statements_reset()').catch(async () => { await c.pool.query('CREATE EXTENSION pg_stat_statements'); await c.pool.query('SELECT pg_stat_statements_reset()'); });

console.error('workload …');
await t('200 checkouts', async () => {
  for (let i = 0; i < 200; i += 1) {
    await c.useCases.placeOrder({ customerId: `usr_${i}`, idempotencyKey: randomUUID(), context: ctx, request: {
      currency: 'EUR', items: [{ sku: 'SKU-1', quantity: 1 }], paymentToken: 'tok', shippingAddress: { recipientName: 'A', line1: 'S 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } } });
  }
});
await t('1 000 order-list pages', async () => {
  for (let i = 0; i < 500; i += 1) {
    const p1 = await c.useCases.listMyOrders({ principal: customer(i * 197 % 100000), limit: 20 });
    if (p1.nextCursor) await c.useCases.listMyOrders({ principal: customer(i * 197 % 100000), limit: 20, cursor: p1.nextCursor });
  }
});
await t('500 order reads + 500 timelines', async () => {
  for (let i = 1; i <= 500; i += 1) {
    const id = `ord_${String(i * 991 % 500000 || 1).padStart(8, '0')}`;
    const principal = { subject: 'adm', roles: ['admin'] };
    await c.useCases.getOrder({ orderId: id, principal });
    await c.useCases.getOrderTimeline({ orderId: id, principal });
  }
});
await t('20 saga-timeout ticks', async () => { for (let i = 0; i < 20; i += 1) await c.checkoutSaga.processDueTimeouts({ limit: 100 }); });
await t('300 outbox-backlog reads (/health/ready)', async () => { for (let i = 0; i < 300; i += 1) await outboxBacklog(c.pool); });
await t('purge jobs', async () => {
  await purgePublishedOutbox(c.pool, { olderThan: new Date(Date.now() - 6.5 * 86_400_000), maxBatches: 10 });
  await purgeExpiredIdempotencyKeys(c.pool, { now: new Date(), maxBatches: 10 });
  await purgeProcessedMessages(c.pool, { consumer: 'order-service', olderThan: new Date(Date.now() - 14 * 86_400_000), maxBatches: 10 });
});

const { rows } = await c.pool.query(`
  SELECT calls, round(total_exec_time)::int AS total_ms, round(mean_exec_time::numeric, 2)::float AS mean_ms,
         shared_blks_hit + shared_blks_read AS blocks, regexp_replace(left(query, 110), '\\s+', ' ', 'g') AS query
    FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND query NOT ILIKE '%pg_stat_statements%' AND query NOT IN ('BEGIN', 'COMMIT', 'ROLLBACK')
   ORDER BY total_exec_time DESC LIMIT 12`);
console.log('A. Where the time went (pg_stat_statements, this workload, top 12 by total time)');
console.table(rows);

// ---------------------------------------------------------------- B. the worst query, before and after
const PART17_BACKLOG = `SELECT count(*) FILTER (WHERE published_at IS NULL AND failed_at IS NULL)::int AS pending,
  count(*) FILTER (WHERE failed_at IS NOT NULL)::int AS parked,
  extract(epoch FROM now() - min(created_at) FILTER (WHERE published_at IS NULL AND failed_at IS NULL)) * 1000 AS oldest_pending_ms FROM outbox`;
const PART27_BACKLOG = `SELECT (SELECT count(*) FROM outbox WHERE published_at IS NULL AND failed_at IS NULL)::int AS pending,
  (SELECT count(*) FROM outbox WHERE failed_at IS NOT NULL)::int AS parked,
  (SELECT extract(epoch FROM now() - min(created_at)) * 1000 FROM outbox WHERE published_at IS NULL AND failed_at IS NULL) AS oldest_pending_ms`;
async function explain(sql) {
  const { rows } = await c.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
  const plan = rows[0]['QUERY PLAN'][0];
  const nodes = [];
  (function walk(n) { nodes.push(n['Node Type'] + (n['Index Name'] ? ` (${n['Index Name']})` : '')); (n.Plans ?? []).forEach(walk); })(plan.Plan);
  const blocks = plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'];
  return { ms: +plan['Execution Time'].toFixed(2), blocks, nodes: [...new Set(nodes)].join(' → ') };
}
const before = await explain(PART17_BACKLOG);
const after = await explain(PART27_BACKLOG);
const answer = (await c.pool.query(PART17_BACKLOG)).rows[0];
const answer2 = (await c.pool.query(PART27_BACKLOG)).rows[0];
console.log('\nB. outboxBacklog(): the Part 17 query and the Part 27 query on the same 2 M-row outbox (EXPLAIN ANALYZE, BUFFERS)');
console.table([
  { query: 'Part 17: one pass, FILTER', 'ms': before.ms, 'buffer pages': before.blocks, plan: before.nodes, 'pending/parked': `${answer.pending}/${answer.parked}` },
  { query: 'Part 27: sub-queries on partial indexes', 'ms': after.ms, 'buffer pages': after.blocks, plan: after.nodes, 'pending/parked': `${answer2.pending}/${answer2.parked}` },
]);

await c.pool.end();
if (!KEEP) await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
