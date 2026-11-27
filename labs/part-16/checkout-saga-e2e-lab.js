#!/usr/bin/env node
/**
 * Part 16 lab — the WHOLE checkout saga, end to end, with the real code of three services:
 *
 *   order-service      placeOrder → saga orchestrator (Kafka reply consumer + timeout scheduler)
 *   inventory-service  ReserveInventory / ReleaseInventory / CommitReservation consumers (RabbitMQ)
 *   payment-service    ProcessPayment / RefundPayment consumers (RabbitMQ) + fake PayFast
 *
 * Each service has its OWN PostgreSQL database. Messages leave each database through its outbox.
 * Outbox → brokers: since Part 17 the REAL publisher (createOutboxRunners: advisory-lock leader, seq order,
 * LISTEN/NOTIFY wake-up). LAB_RELAY=1 runs the original 20-line Part 16 stand-in instead (published_at polling).
 * Before Part 17 that stand-in was the only option; Part 17 builds * the real publisher. RabbitMQ is the in-process emulator unless AMQP_URL is set; Kafka is whatever
 * KAFKA_BROKERS points at (kfake in this book's environment).
 *
 * 32 checkouts, four kinds:
 *   20 × MUG-BLUE, card ok                 → CONFIRMED
 *    5 × MUG-BLUE, card declined           → CANCELLED (CARD_DECLINED), stock released
 *    5 × POSTER-LTD (only 2 in stock)      → 2 CONFIRMED, 3 CANCELLED (INSUFFICIENT_STOCK)
 *    2 × MUG-BLUE, PSP answers after 4 s   → saga gives up after 1.5 s + 0.5 s grace (lab timeouts)
 *                                            → CANCELLED (PAYMENT_TIMEOUT), then the late charge is REFUNDED
 *
 *   KAFKA_BROKERS=127.0.0.1:9092 node labs/part-16/checkout-saga-e2e-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createRabbitConnection, createPublisher, assertExchanges, assertWorkQueue, QUEUES,
  createKafka, createEventProducer, ensureTopics, createOutboxRunners,
} from '@shopflow/messaging';
import { buildContainer as buildOrder } from '../../services/order-service/src/container.js';
import { loadConfig as orderConfig } from '../../services/order-service/src/config.js';
import { migrate as migrateOrder } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { createSagaReplyConsumer } from '../../services/order-service/src/adapters/messaging/saga-reply-consumer.js';
import { createSagaTimeoutScheduler } from '../../services/order-service/src/adapters/messaging/saga-timeout-scheduler.js';
import { buildContainer as buildInventory } from '../../services/inventory-service/src/container.js';
import { loadConfig as inventoryConfig } from '../../services/inventory-service/src/config.js';
import { migrate as migrateInventory } from '../../services/inventory-service/src/adapters/persistence/migrate.js';
import { createInventoryCommandConsumers } from '../../services/inventory-service/src/adapters/messaging/command-consumers.js';
import { buildContainer as buildPayment } from '../../services/payment-service/src/container.js';
import { loadConfig as paymentConfig } from '../../services/payment-service/src/config.js';
import { migrate as migratePayment } from '../../services/payment-service/src/adapters/persistence/migrate.js';
import { createPaymentCommandConsumers } from '../../services/payment-service/src/adapters/messaging/command-consumers.js';
import { createFakePayFast } from '../../services/payment-service/src/adapters/psp/fake-payfast.js';

const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const urlFor = (db) => ADMIN_URL.replace(/\/[^/]*$/, `/${db}`);
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, trace() {}, child() { return quiet; } };
const run = `${process.pid}`;
const DB = { order: `lab16_order_${run}`, inventory: `lab16_inventory_${run}`, payment: `lab16_payment_${run}` };

// ---------------------------------------------------------------- databases (one per service)
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
for (const name of Object.values(DB)) await admin.query(`CREATE DATABASE ${name}`);
await migrateOrder(urlFor(DB.order), quiet);
await migrateInventory(urlFor(DB.inventory), quiet);
await migratePayment(urlFor(DB.payment), quiet);

// ---------------------------------------------------------------- the three services
const prices = { 'MUG-BLUE': 899, 'POSTER-LTD': 2500 };
const order = buildOrder(orderConfig({
  NODE_ENV: 'test', DATABASE_URL: urlFor(DB.order), PRODUCT_SERVICE_URL: 'http://unused.local',
  JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks',
}), {
  logger: quiet, jwks: {},
  catalog: { getPricesForSkus: async (skus) => new Map(skus.map((s) => [s, { name: s, priceMinor: prices[s], currency: 'EUR' }])) },
  sagaTimeouts: { paymentMs: 1_500, paymentGraceMs: 500 },        // lab scale; production: 15 min + 1 min
});
const inventory = buildInventory(inventoryConfig({ NODE_ENV: 'test', DATABASE_URL: urlFor(DB.inventory), JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks' }), { logger: quiet, jwks: {} });

// PayFast: tok_slow = a card the PSP answers only after 4 s (the saga has given up by then)
const payfast = createFakePayFast();
const psp = {
  ...payfast,
  async charge(req) {
    if (req.paymentToken !== 'tok_slow') return payfast.charge(req);
    await sleep(4_000);
    return payfast.charge({ ...req, paymentToken: 'tok_ok' });
  },
  refund: (req) => payfast.refund(req),
};
const payment = buildPayment(paymentConfig({ NODE_ENV: 'test', DATABASE_URL: urlFor(DB.payment) }), { logger: quiet, psp });

await inventory.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_1', variants: [{ sku: 'MUG-BLUE' }, { sku: 'POSTER-LTD' }] } });
for (const [sku, n] of [['MUG-BLUE', 100], ['POSTER-LTD', 2]]) {
  await inventory.useCases.adjustStock({ sku, delta: n, reason: 'RECEIVED', actor: 'lab', context: { requestId: 'r', correlationId: 'c' } });
}
await inventory.pool.query('TRUNCATE outbox');

// ---------------------------------------------------------------- brokers
const amqp = process.env.AMQP_URL ? await import('amqplib') : await import('@onify/fake-amqplib');
if (!process.env.AMQP_URL) amqp.resetMock();
const AMQP = process.env.AMQP_URL ?? 'amqp://localhost/lab16';
const rabbit = (name) => createRabbitConnection({ url: AMQP, connect: amqp.connect, name, logger: quiet });
const inventoryRabbit = rabbit('inventory');
const paymentRabbit = rabbit('payment');
const relayRabbit = rabbit('relay');
const consumers = [
  ...createInventoryCommandConsumers({ rabbit: inventoryRabbit, commandHandlers: inventory.commandHandlers, logger: quiet }),
  ...createPaymentCommandConsumers({ rabbit: paymentRabbit, processPayment: payment.processPayment, refundPayment: payment.refundPayment, logger: quiet }),
];
const publisher = createPublisher({ rabbit: relayRabbit, logger: quiet });
for (const r of [inventoryRabbit, paymentRabbit, relayRabbit]) await r.start();
const amqpAdmin = await (await amqp.connect(AMQP)).createChannel();
await assertExchanges(amqpAdmin);
await assertWorkQueue(amqpAdmin, QUEUES.notificationEmail);       // notification-service is not running in this lab

const kafka = createKafka({ brokers, clientId: 'lab16', logger: quiet });
const kafkaAdmin = kafka.admin();
await kafkaAdmin.connect();
await ensureTopics(kafkaAdmin, { replicationFactor: Math.min(3, brokers.length) });
const producer = createEventProducer({ kafka, logger: quiet });
await producer.start();

const replies = createSagaReplyConsumer({ kafka, checkoutSaga: order.checkoutSaga, groupId: `lab16-saga-${run}`, logger: quiet });
await replies.start();
const timeouts = createSagaTimeoutScheduler({ checkoutSaga: order.checkoutSaga, logger: quiet, intervalMs: 100 });
await timeouts.start();

// ---------------------------------------------------------------- outbox → brokers
const MODE = process.env.LAB_RELAY === '1' ? 'Part 16 lab relay (20 ms polling)' : 'Part 17 outbox publisher (NOTIFY + 1 s poll)';
const outboxes = process.env.LAB_RELAY === '1' ? [] : [
  createOutboxRunners({ pool: order.pool, service: 'order-service', rabbit: relayRabbit, kafka, logger: quiet }),
  createOutboxRunners({ pool: inventory.pool, service: 'inventory-service', kafka, logger: quiet }),
  createOutboxRunners({ pool: payment.pool, service: 'payment-service', kafka, logger: quiet }),
];
for (const o of outboxes) for (const r of o.runners) await r.start();

// the original Part 16 stand-in
const sentByType = {};
async function relay(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM outbox WHERE published_at IS NULL ORDER BY created_at, id LIMIT 200 FOR UPDATE SKIP LOCKED');
    const events = rows.filter((r) => r.kind === 'event');
    if (events.length) await producer.send(events.map((r) => ({ topic: r.destination, key: r.routing_key, envelope: r.envelope })));
    for (const r of rows.filter((x) => x.kind === 'command')) {
      await publisher.publish({ exchange: r.destination, routingKey: r.routing_key, envelope: r.envelope });
    }
    for (const r of rows) sentByType[r.message_type] = (sentByType[r.message_type] ?? 0) + 1;
    if (rows.length) await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
let relaying = process.env.LAB_RELAY === '1';
const relayLoop = (async () => {
  while (relaying) {
    const n = (await relay(order.pool)) + (await relay(inventory.pool)) + (await relay(payment.pool));
    if (n === 0) await sleep(20);
  }
})();

// ---------------------------------------------------------------- 32 checkouts, concurrently
const kinds = [
  ...Array(20).fill({ sku: 'MUG-BLUE', token: 'tok_ok', qty: 2 }),
  ...Array(5).fill({ sku: 'MUG-BLUE', token: 'tok_declined', qty: 1 }),
  ...Array(5).fill({ sku: 'POSTER-LTD', token: 'tok_ok', qty: 1 }),
  ...Array(2).fill({ sku: 'MUG-BLUE', token: 'tok_slow', qty: 1 }),
];
const started = Date.now();
const placed = await Promise.all(kinds.map(async (k, i) => {
  const { order: o } = await order.useCases.placeOrder({
    customerId: `usr_${i}`, idempotencyKey: randomUUID(), contactEmail: `kunde${i}@example.com`,
    context: { correlationId: `checkout-${i}`, requestId: `req-${i}` },
    request: {
      currency: 'EUR', items: [{ sku: k.sku, quantity: k.qty }], paymentToken: k.token,
      shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
    },
  });
  return { ...k, orderId: o.id };
}));

// wait until no saga awaits anything, no payment is in flight at the PSP, and every outbox is drained
const pending = async () => {
  const { rows: [s] } = await order.pool.query('SELECT count(*)::int AS n FROM checkout_sagas WHERE awaiting IS NOT NULL');
  const { rows: [inFlight] } = await payment.pool.query("SELECT count(*)::int AS n FROM payments WHERE status = 'INITIATED'");
  let unpublished = inFlight.n;
  for (const svc of [order, inventory, payment]) unpublished += (await svc.pool.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL')).rows[0].n;
  return s.n + unpublished;
};
while (await pending() > 0) {
  if (Date.now() - started > 60_000) {
    for (const o of outboxes) console.error(o.publisher.name, JSON.stringify(await o.health()), JSON.stringify(o.publisher.stats));
    throw new Error('saga did not settle in 60 s');
  }
  await sleep(100);
}
const settledMs = Date.now() - started;
await sleep(500);                                                   // last commands (commit) reach their consumers

// ---------------------------------------------------------------- audit: three databases + the PSP ledger
const { rows: orders } = await order.pool.query(
  `SELECT o.id, o.status, o.cancellation_reason, o.total_minor, s.refund_status,
          extract(epoch FROM (o.updated_at - o.created_at)) * 1000 AS ms
     FROM orders o JOIN checkout_sagas s ON s.order_id = o.id`);
const byId = new Map(orders.map((o) => [o.id, o]));
const outcome = {};
for (const p of placed) {
  const o = byId.get(p.orderId);
  const key = `${p.sku} ${p.token} → ${o.status}${o.cancellation_reason ? ` (${o.cancellation_reason})` : ''}${o.refund_status ? `, refund ${o.refund_status}` : ''}`;
  outcome[key] = (outcome[key] ?? 0) + 1;
}
const { rows: pays } = await payment.pool.query('SELECT order_id, status FROM payments');
const payStatus = Object.fromEntries(pays.map((p) => [p.order_id, p.status]));
const { rows: stock } = await inventory.pool.query('SELECT sku, on_hand FROM stock_items ORDER BY sku');
const { rows: [{ n: reservationsLeft }] } = await inventory.pool.query('SELECT count(*)::int AS n FROM reservations');
const { rows: [{ n: sales }] } = await inventory.pool.query("SELECT count(*)::int AS n FROM stock_movements WHERE reason = 'SALE'");
const confirmed = orders.filter((o) => o.status === 'CONFIRMED');
const soldMugs = placed.filter((p) => p.sku === 'MUG-BLUE' && byId.get(p.orderId).status === 'CONFIRMED').reduce((n, p) => n + p.qty, 0);
const soldPosters = placed.filter((p) => p.sku === 'POSTER-LTD' && byId.get(p.orderId).status === 'CONFIRMED').length;
const net = placed.reduce((sum, p) => sum + payfast.netCharged(p.orderId), 0);
const notifications = (await amqpAdmin.checkQueue(QUEUES.notificationEmail.name)).messageCount;
const ms = confirmed.map((o) => Number(o.ms)).sort((a, b) => a - b);

console.log(`\n${placed.length} checkouts settled in ${(settledMs / 1000).toFixed(1)} s (PostgreSQL ×3, RabbitMQ ${process.env.AMQP_URL ? 'real' : 'emulator'}, Kafka ${brokers.length} broker(s))`);
console.table(Object.entries(outcome).map(([what, n]) => ({ 'checkout → outcome': what, orders: n })));
const published = {};
for (const svc of [order, inventory, payment]) {
  for (const r of (await svc.pool.query('SELECT message_type, count(*)::int AS n FROM outbox WHERE published_at IS NOT NULL GROUP BY 1')).rows) {
    published[r.message_type] = (published[r.message_type] ?? 0) + r.n;
  }
}
console.log(`outbox → brokers: ${MODE}`);
console.log('messages published:', Object.entries(published).sort().map(([t, n]) => `${t} ${n}`).join(' · '));

const checks = [
  ['every order is final (CONFIRMED or CANCELLED)', orders.every((o) => ['CONFIRMED', 'CANCELLED'].includes(o.status))],
  ['every saga finished (awaits nothing), no payment in flight', (await pending()) === 0],
  ['late charges were refunded (REFUNDED = PAYMENT_TIMEOUT orders)', pays.filter((p) => p.status === 'REFUNDED').length === orders.filter((o) => o.cancellation_reason === 'PAYMENT_TIMEOUT').length],
  ['CONFIRMED ⇔ payment SUCCEEDED', confirmed.every((o) => payStatus[o.id] === 'SUCCEEDED') && pays.filter((p) => p.status === 'SUCCEEDED').length === confirmed.length],
  ['money taken (PSP ledger, net) = sum of CONFIRMED totals', net === confirmed.reduce((s, o) => s + Number(o.total_minor), 0)],
  ['no reservation left behind', reservationsLeft === 0],
  ['MUG-BLUE on hand = 100 − units sold', stock.find((s) => s.sku === 'MUG-BLUE').on_hand === 100 - soldMugs],
  ['POSTER-LTD on hand = 2 − units sold, never negative', stock.find((s) => s.sku === 'POSTER-LTD').on_hand === 2 - soldPosters],
  ['one SALE movement per confirmed order line', sales === confirmed.length],
  ['one notification per order (deterministic id)', notifications === placed.length],
];
console.log('\ninvariants across three databases and the PSP:');
for (const [what, ok] of checks) console.log(`  ${ok ? '✔' : '✘'} ${what}`);
console.log(`\nconfirmed orders: placed → CONFIRMED  p50 ${Math.round(ms[Math.floor(ms.length / 2)])} ms, max ${Math.round(ms.at(-1))} ms`);

// ---------------------------------------------------------------- shutdown
relaying = false;
await relayLoop;
for (const o of outboxes) for (const r of [...o.runners].reverse()) await r.stop();
await timeouts.stop();
await replies.stop();
for (const c of consumers) await c.stop();
for (const r of [inventoryRabbit, paymentRabbit, relayRabbit]) await r.stop();
await producer.stop();
await kafkaAdmin.disconnect();
for (const svc of [order, inventory, payment]) await svc.pool.end();
for (const name of Object.values(DB)) await admin.query(`DROP DATABASE ${name}`);
await admin.end();
process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
