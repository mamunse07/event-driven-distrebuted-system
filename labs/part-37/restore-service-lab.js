// Part 37.2 lab — restoring ONE service's database in a system of several.
//
//   order_db, payment_db, inventory_db — each service's real migrations; orders placed through order-service's
//   real placeOrder use case; its outbox published to Kafka with the real event producer. What the saga would do
//   in the other services (payments, reservations, sales) the lab writes directly, as those services would.
//
//   T     = the recovery point: a copy of order_db (CREATE DATABASE … TEMPLATE: crash-consistent, like a snapshot;
//           Part 27 measured PITR itself)
//   after T: more orders, payments, a saga that moves on — then order_db is lost and restored to T
//   then tools/dr/reconcile-orders.js: what disagrees, what the event log can rebuild, what it cannot
//
// Run: ADMIN_DATABASE_URL=… KAFKA_BROKERS=127.0.0.1:9092,… node labs/part-37/restore-service-lab.js [--json out.json]
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { createKafka, createEventProducer, ensureTopics } from '@shopflow/messaging';
import { migrate as migrateOrders } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { migrate as migratePayments } from '../../services/payment-service/src/adapters/persistence/migrate.js';
import { migrate as migrateInventory } from '../../services/inventory-service/src/adapters/persistence/migrate.js';
import { loadConfig } from '../../services/order-service/src/config.js';
import { buildContainer } from '../../services/order-service/src/container.js';
import { readOrderCreatedSince, reconcile, applyRecovery, TOPIC } from '../../tools/dr/reconcile-orders.js';

const ADMIN = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const BROKERS = (process.env.KAFKA_BROKERS ?? '127.0.0.1:9092').split(',');
const url = (db) => ADMIN.replace(/\/[^/]*$/, `/${db}`);
const DB = { orders: 'drlab_order', payments: 'drlab_payment', inventory: 'drlab_inventory' };
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };
const SKUS = { 'MUG-BLUE': 1299, 'TEE-RED-M': 1999, 'CAP-GREY': 899 };
const catalog = { async getPricesForSkus(skus) { return new Map(skus.map((s) => [s, { name: s, priceMinor: SKUS[s], currency: 'EUR' }])); } };
const ms = (t0) => Math.round(performance.now() - t0);
const admin = new pg.Client({ connectionString: ADMIN });
await admin.connect();
const terminate = (db) => admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [db]);
for (const db of [...Object.values(DB), `${DB.orders}_backup`]) { await terminate(db); await admin.query(`DROP DATABASE IF EXISTS ${db}`); }
for (const db of Object.values(DB)) await admin.query(`CREATE DATABASE ${db}`);
await migrateOrders(url(DB.orders), silent);
await migratePayments(url(DB.payments), silent);
await migrateInventory(url(DB.inventory), silent);
const payments = new pg.Pool({ connectionString: url(DB.payments), max: 2 });
const inventory = new pg.Pool({ connectionString: url(DB.inventory), max: 2 });
for (const sku of Object.keys(SKUS)) await inventory.query("INSERT INTO stock_items (sku, product_id, on_hand) VALUES ($1, $2, 1000)", [sku, `prd_${sku}`]);

const kafka = createKafka({ brokers: BROKERS, clientId: 'dr-lab', logger: silent });
const kadmin = kafka.admin();
await kadmin.connect();
await ensureTopics(kadmin, { names: [TOPIC], replicationFactor: 3 });
await kadmin.disconnect();
const producer = createEventProducer({ kafka, logger: silent });
await producer.start();

let order;      // order-service's container: real use case, real repositories, real outbox
const openOrderService = () => {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: url(DB.orders), PRODUCT_SERVICE_URL: 'http://unused.local',
    JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0' });
  order = buildContainer(config, { logger: silent, catalog, jwks: {} });
};
openOrderService();

async function place(n) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const items = Object.keys(SKUS).filter((_, k) => (i + k) % 2 === 0).map((sku) => ({ sku, quantity: 1 + (i % 3) }));
    const { order: o } = await order.useCases.placeOrder({
      customerId: `cus_${String(i % 17).padStart(3, '0')}`, idempotencyKey: randomUUID(), context: { requestId: randomUUID(), correlationId: randomUUID() },
      request: { currency: 'EUR', items, paymentToken: 'tok_lab', shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } },
    });
    ids.push({ id: o.id, total: o.total.amountMinor, lines: items });
  }
  return ids;
}
/** what the saga makes the OTHER services do: a reservation, a payment, and — when paid — the sale */
async function sagaStep(o, { paid }) {
  const now = new Date();
  for (const l of o.lines) await inventory.query('INSERT INTO reservations (order_id, sku, quantity, expires_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [o.id, l.sku, l.quantity, new Date(Date.now() + 15 * 60_000)]);
  await payments.query(`INSERT INTO payments (id, order_id, amount, currency, status, provider_ref, created_at, updated_at) VALUES ($1, $2, $3, 'EUR', $4, $5, $6, $6)
    ON CONFLICT (order_id) DO UPDATE SET status = EXCLUDED.status, provider_ref = EXCLUDED.provider_ref, updated_at = EXCLUDED.updated_at`,
  [`pay_${o.id.slice(4)}`, o.id, o.total, paid ? 'SUCCEEDED' : 'INITIATED', paid ? `psp_${o.id.slice(-8)}` : null, now]);
  if (!paid) return order.pool.query("UPDATE orders SET status = 'AWAITING_PAYMENT', updated_at = now() WHERE id = $1", [o.id]);
  for (const l of o.lines) {
    await inventory.query("INSERT INTO stock_movements (id, sku, delta, reason, order_id, actor) VALUES ($1, $2, $3, 'SALE', $4, 'inventory-service') ON CONFLICT DO NOTHING", [randomUUID(), l.sku, -l.quantity, o.id]);
  }
  await inventory.query('DELETE FROM reservations WHERE order_id = $1', [o.id]);
  await order.pool.query("UPDATE orders SET status = 'CONFIRMED', updated_at = now() WHERE id = $1", [o.id]);
  await order.pool.query("INSERT INTO order_timeline (order_id, status, occurred_at) VALUES ($1, 'CONFIRMED', now())", [o.id]);
}
/** the outbox publisher's job, with the real producer: events to Kafka, commands marked as sent (RabbitMQ) */
async function publishOutbox({ keep = 0 } = {}) {
  const { rows } = await order.pool.query('SELECT id, kind, destination, routing_key, envelope FROM outbox WHERE published_at IS NULL ORDER BY seq');
  const batch = keep ? rows.slice(0, -keep) : rows;
  const events = batch.filter((r) => r.kind === 'event');
  if (events.length) await producer.send(events.map((r) => ({ topic: r.destination, key: r.routing_key, envelope: r.envelope })));
  if (batch.length) await order.pool.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1)', [batch.map((r) => r.id)]);
  return { events: events.length, held: rows.length - batch.length };
}

const report = { steps: [] };
const step = (name, detail, t) => { report.steps.push({ step: name, ms: t, detail }); console.log(`  ${name.padEnd(54)} ${String(t ?? '').padStart(6)} ms   ${detail}`); };
console.log('\nRestore order_db in a system of three services (PostgreSQL 16, Kafka test cluster)\n');

// before T: 40 orders — 35 paid and confirmed, 5 waiting for payment; the outbox mostly published
let t0 = performance.now();
const before = await place(40);
for (const [i, o] of before.entries()) await sagaStep(o, { paid: i < 35 });
const pub1 = await publishOutbox({ keep: 4 });
step('before T: 40 orders (35 confirmed, 5 awaiting payment)', `${pub1.events} events to Kafka, ${pub1.held} outbox rows not yet published`, ms(t0));

// T: the recovery point
await order.pool.end();
await terminate(DB.orders);
t0 = performance.now();
const T = new Date();
await admin.query(`CREATE DATABASE ${DB.orders}_backup TEMPLATE ${DB.orders}`);
step('T: recovery point of order_db', T.toISOString(), ms(t0));
openOrderService();

// after T: 15 new orders (12 paid, 3 not), 3 of the 5 waiting orders get paid, everything published
t0 = performance.now();
const after = await place(15);
for (const [i, o] of after.entries()) await sagaStep(o, { paid: i < 12 });
for (const o of before.slice(35, 38)) await sagaStep(o, { paid: true });
const pub2 = await publishOutbox();
step('after T: 15 new orders, 3 earlier ones paid', `${pub2.events} events to Kafka`, ms(t0));

// the disaster and the restore
await order.pool.end();
await terminate(DB.orders);
await admin.query(`DROP DATABASE ${DB.orders}`);
t0 = performance.now();
await admin.query(`CREATE DATABASE ${DB.orders} TEMPLATE ${DB.orders}_backup`);
const restoreMs = ms(t0);
step('order_db lost; restored from the recovery point', `${DB.orders} ← ${DB.orders}_backup`, restoreMs);

// reconcile
const orders = new pg.Pool({ connectionString: url(DB.orders), max: 2 });
t0 = performance.now();
const events = await readOrderCreatedSince({ kafka, since: T });
const readMs = ms(t0);
t0 = performance.now();
const findings = await reconcile({ orders, payments, inventory, events });
step('event log read from T (offsets by timestamp)', `${events.size} OrderCreated since T`, readMs);
step('reconcile: order_db against payment_db, inventory_db', `${findings.lost.length} lost, ${findings.behind.length} behind, ${findings.moneyMismatch.length} amount mismatches, outbox to re-send ${JSON.stringify(findings.outboxToResend)}`, ms(t0));
const blind = await reconcile({ orders, payments, inventory, events: new Map() });
step('… the same, had the event log been lost too (region)', `${blind.lost.length} lost, ${blind.rebuildable} rebuildable, ${blind.unrecoverable.filter((l) => l.payment === 'SUCCEEDED').length} of them paid`, null);
t0 = performance.now();
const recovered = await applyRecovery({ orders, findings, events });
step('roll forward: lost orders recreated from OrderCreated', `${recovered} recreated (address missing, timeline RECOVERED)`, ms(t0));
const again = await reconcile({ orders, payments, inventory, events });
step('reconcile again', `${again.lost.length} lost, ${again.behind.length} behind`, null);
const { rows: [addr] } = await orders.query("SELECT count(*)::int AS n FROM orders WHERE shipping_address ? 'missing'");
const lostIds = findings.lost.slice(0, 2);

report.summary = {
  recoveryPoint: T, restoreMs, eventsRead: events.size, readMs,
  lost: findings.lost.length, lostWithPayment: findings.lost.filter((l) => l.payment === 'SUCCEEDED').length,
  rebuildable: findings.rebuildable, unrecoverable: findings.unrecoverable.length, behind: findings.behind.length,
  withoutEventLog: { lost: blind.lost.length, rebuildable: blind.rebuildable, paid: blind.unrecoverable.filter((l) => l.payment === 'SUCCEEDED').length },
  outboxToResend: findings.outboxToResend, recovered, addressMissing: addr.n, behindAfter: again.behind.length,
};
console.log('\nfindings (first entries):');
console.log(`  lost:   ${JSON.stringify(lostIds)}`);
console.log(`  behind: ${JSON.stringify(findings.behind.slice(0, 2))}`);
console.log('\nstill to do by a person (runbook restore-service-db):');
console.log(`  ${again.behind.length} orders whose saga moved on after T: re-drive (the saga's timeout sweep, Part 16)`);
console.log(`  ${addr.n} recovered orders without a shipping address: ask the customer before shipping`);
console.log(`  ${findings.outboxToResend.event ?? 0} events + ${findings.outboxToResend.command ?? 0} commands re-sent from the restored outbox: consumers deduplicate (Part 18)`);
console.log('  idempotency keys of the lost orders are gone: a retry within 24 h creates a new order');
const out = process.argv[process.argv.indexOf('--json') + 1];
if (process.argv.includes('--json')) writeFileSync(out, JSON.stringify(report, null, 2));

await producer.stop();
await Promise.all([orders.end(), payments.end(), inventory.end()]);
for (const db of [...Object.values(DB), `${DB.orders}_backup`]) { await terminate(db); await admin.query(`DROP DATABASE IF EXISTS ${db}`); }
await admin.end();
