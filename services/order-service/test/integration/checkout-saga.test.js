import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createEvent, createPgInbox } from '@shopflow/messaging';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { makeUnitOfWork } from '../../src/adapters/persistence/db.js';
import { createOrderRepository } from '../../src/adapters/persistence/order.repository.js';
import { createSagaRepository } from '../../src/adapters/persistence/saga.repository.js';
import { createTimelineRepository } from '../../src/adapters/persistence/timeline.repository.js';
import { createOutboxRepository } from '../../src/adapters/persistence/outbox.repository.js';
import { makeCheckoutSaga, DEFAULT_SAGA_TIMEOUTS } from '../../src/application/checkout-saga.js';
import { ids } from '../../src/infrastructure/ids.js';
import { outcomeOf } from '../../src/adapters/metrics/checkout-metrics.js';

/*
 * The checkout saga against REAL PostgreSQL (Part 16). Replies are fed in directly as envelopes,
 * exactly as the Kafka consumer would hand them over; the clock is controlled, so timeouts are
 * tested without waiting. Every test ends with the saga's invariants (assertInvariants).
 */
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `order_saga_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };
const fakeCatalog = { async getPricesForSkus(skus) { return new Map(skus.map((s) => [s, { name: s, priceMinor: 1999, currency: 'EUR' }])); } };
const T = DEFAULT_SAGA_TIMEOUTS;

const clock = { t: Date.parse('2026-10-09T10:00:00Z'), now() { return new Date(this.t); }, advance(ms) { this.t += ms; } };
let admin;
let c;
const completions = [];                                   // Part 30.1: the saga's onCompleted port

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  const config = loadConfig({
    NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL, PRODUCT_SERVICE_URL: 'http://unused.local',
    JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks',
  });
  c = buildContainer(config, { logger: silent, catalog: fakeCatalog, clock, jwks: {}, onCheckoutCompleted: (x) => completions.push(x) });
});
beforeEach(async () => {
  await c.pool.query('TRUNCATE order_timeline, checkout_sagas, processed_messages, outbox, idempotency_keys, order_lines, orders');
});
afterAll(async () => {
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

// ---------------------------------------------------------------- helpers
async function placeOrder({ email = 'kunde@example.com' } = {}) {
  const { order } = await c.useCases.placeOrder({
    customerId: 'usr_1', idempotencyKey: randomUUID(), contactEmail: email,
    context: { correlationId: 'corr-checkout', requestId: 'req-1' },
    request: {
      currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 2 }], paymentToken: 'tok_ok',
      shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
    },
  });
  return order.id;
}
const reply = (type, payload, id = randomUUID()) => createEvent({
  id, type, occurredAt: clock.now().toISOString(), producer: 'test', aggregateType: 'X', aggregateId: payload.orderId,
  correlationId: 'corr-checkout', payload,
});
const send = (type, payload, id) => c.checkoutSaga.handleReply(reply(type, payload, id));
const succeeded = (orderId) => ({ paymentId: 'pay_1', orderId, amount: 3998, currency: 'EUR', providerRef: 'pf_1' });

async function state(orderId) {
  const { rows: [r] } = await c.pool.query(
    `SELECT o.status, o.cancellation_reason, s.awaiting, s.attempts, s.payment_token, s.contact_email, s.refund_status
       FROM orders o JOIN checkout_sagas s ON s.order_id = o.id WHERE o.id = $1`, [orderId]);
  return r;
}
async function sent(orderId) {
  const { rows } = await c.pool.query(
    `SELECT message_type FROM outbox
      WHERE $1 IN (envelope->'payload'->>'orderId', envelope->'payload'->'data'->>'orderId')
      ORDER BY created_at, id`, [orderId]);
  return rows.map((r) => r.message_type);
}
const count = (list, type) => list.filter((t) => t === type).length;
const history = async (orderId) => (await c.useCases.getOrderTimeline({ orderId, principal: { subject: 'usr_1', roles: ['customer'] } }))
  .entries.map((e) => (e.reason ? `${e.status}:${e.reason}` : e.status));

/** What must hold whenever the saga is NOT waiting for anything. */
async function assertInvariants(orderId) {
  const s = await state(orderId);
  const out = await sent(orderId);
  expect(s.payment_token, 'token wiped after the payment step').toBeNull();
  if (s.awaiting === null) expect(s.contact_email, 'e-mail wiped when the saga ends').toBeNull();
  if (s.status === 'CONFIRMED') {
    expect(count(out, 'CommitReservation')).toBeGreaterThanOrEqual(1);
    expect(count(out, 'OrderConfirmed')).toBe(1);
    expect(count(out, 'RefundPayment')).toBe(0);
  }
  if (s.status === 'CANCELLED') {
    expect(count(out, 'OrderCancelled')).toBe(1);
    expect(count(out, 'CommitReservation')).toBe(0);
  }
}

// ---------------------------------------------------------------- the paths
describe('checkout saga — happy path and backward recovery', () => {
  it('reserve → pay → CONFIRMED: commit stock, confirm, notify; token and e-mail wiped', async () => {
    const id = await placeOrder();
    expect(await state(id)).toMatchObject({ status: 'PENDING', awaiting: 'INVENTORY_RESERVATION', payment_token: 'tok_ok' });

    expect(await send('InventoryReserved', { orderId: id, lines: [{ sku: 'MUG-BLUE', quantity: 2 }] }))
      .toMatchObject({ status: 'AWAITING_PAYMENT', awaiting: 'PAYMENT', sent: ['ProcessPayment'] });
    const { rows: [pp] } = await c.pool.query("SELECT envelope FROM outbox WHERE message_type = 'ProcessPayment'");
    expect(pp.envelope.payload).toEqual({ orderId: id, amount: 3998, currency: 'EUR', paymentToken: 'tok_ok' });
    expect(pp.envelope.correlationId).toBe('corr-checkout');

    expect(await send('PaymentSucceeded', succeeded(id)))
      .toMatchObject({ status: 'CONFIRMED', awaiting: null, sent: ['CommitReservation', 'OrderConfirmed', 'NotificationRequested'] });
    expect(await sent(id)).toEqual(['OrderCreated', 'ReserveInventory', 'ProcessPayment', 'CommitReservation', 'OrderConfirmed', 'NotificationRequested']);
    expect(await history(id)).toEqual(['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED']);                    // Part 19 read model
    await assertInvariants(id);
  });

  it('reservation failed → CANCELLED, customer notified, no payment attempted', async () => {
    const id = await placeOrder();
    await send('InventoryReservationFailed', { orderId: id, reason: 'INSUFFICIENT_STOCK', shortages: [] });
    expect(await state(id)).toMatchObject({ status: 'CANCELLED', cancellation_reason: 'INSUFFICIENT_STOCK', awaiting: null });
    expect(await sent(id)).toEqual(['OrderCreated', 'ReserveInventory', 'OrderCancelled', 'NotificationRequested']);
    await assertInvariants(id);
  });

  it('payment declined → CANCELLING + ReleaseInventory → InventoryReleased → CANCELLED', async () => {
    const id = await placeOrder();
    await send('InventoryReserved', { orderId: id, lines: [] });
    expect(await send('PaymentFailed', { paymentId: 'pay_1', orderId: id, reason: 'CARD_DECLINED', retryable: false }))
      .toMatchObject({ status: 'CANCELLING', awaiting: 'INVENTORY_RELEASE', sent: ['ReleaseInventory'] });
    expect((await state(id)).payment_token).toBeNull();
    expect(await send('InventoryReleased', { orderId: id, skus: ['MUG-BLUE'] }))
      .toMatchObject({ status: 'CANCELLED', awaiting: null, sent: ['OrderCancelled', 'NotificationRequested'] });
    await assertInvariants(id);
  });

  it('no e-mail claim → the saga runs the same, only without NotificationRequested', async () => {
    const id = await placeOrder({ email: null });
    await send('InventoryReserved', { orderId: id, lines: [] });
    await send('PaymentSucceeded', succeeded(id));
    expect(count(await sent(id), 'NotificationRequested')).toBe(0);
    expect((await state(id)).status).toBe('CONFIRMED');
  });
});

describe('checkout saga — duplicates, late and unknown replies', () => {
  it('the SAME reply twice (redelivery): inbox → second is a no-op', async () => {
    const id = await placeOrder();
    const eventId = randomUUID();
    await send('InventoryReserved', { orderId: id, lines: [] }, eventId);
    expect(await send('InventoryReserved', { orderId: id, lines: [] }, eventId)).toEqual({ duplicate: true });
    expect(count(await sent(id), 'ProcessPayment')).toBe(1);
  });

  it('a NEW reply with the same meaning (answer to a re-sent command): state decides → no-op', async () => {
    const id = await placeOrder();
    await send('InventoryReserved', { orderId: id, lines: [] });
    expect(await send('InventoryReserved', { orderId: id, lines: [] })).toMatchObject({ status: 'AWAITING_PAYMENT', sent: [] });
    await send('PaymentSucceeded', succeeded(id));
    expect(await send('PaymentSucceeded', succeeded(id))).toMatchObject({ status: 'CONFIRMED', sent: [] });
    await assertInvariants(id);
  });

  it('events the saga does not handle, or for unknown orders, are ignored (tolerant reader)', async () => {
    expect(await c.checkoutSaga.handleReply(reply('PaymentInitiated', { orderId: 'ord_x', paymentId: 'p', amount: 1, currency: 'EUR' })))
      .toEqual({ ignored: 'not a saga reply' });
    expect(await send('InventoryReserved', { orderId: 'ord_unknown', lines: [] })).toEqual({ ignored: 'unknown order' });
  });
});

describe('checkout saga — timeouts (Part 4.5 table)', () => {
  it('reservation: re-send 3 times, then CANCELLED (INVENTORY_TIMEOUT) + a safety ReleaseInventory; a LATE reservation is released again', async () => {
    const id = await placeOrder();
    for (let i = 1; i <= T.reservationResends; i += 1) {
      clock.advance(T.reservationMs);
      expect(await c.checkoutSaga.processDueTimeouts()).toBe(1);
      expect(await state(id)).toMatchObject({ status: 'PENDING', attempts: i });
    }
    clock.advance(T.reservationMs);
    await c.checkoutSaga.processDueTimeouts();
    expect(await state(id)).toMatchObject({ status: 'CANCELLED', cancellation_reason: 'INVENTORY_TIMEOUT', awaiting: null });
    expect(count(await sent(id), 'ReserveInventory')).toBe(1 + T.reservationResends);
    expect(count(await sent(id), 'ReleaseInventory')).toBe(1);

    // inventory was only slow: its reservation arrives now → give the stock back
    expect(await send('InventoryReserved', { orderId: id, lines: [] })).toMatchObject({ status: 'CANCELLED', sent: ['ReleaseInventory'] });
    await assertInvariants(id);
  });

  it('nothing is due before the deadline', async () => {
    await placeOrder();
    clock.advance(T.reservationMs - 1);
    expect(await c.checkoutSaga.processDueTimeouts()).toBe(0);
  });

  it('payment: status query (re-sent ProcessPayment), then cancel; money that arrives LATE is refunded', async () => {
    const id = await placeOrder();
    await send('InventoryReserved', { orderId: id, lines: [] });
    clock.advance(T.paymentMs);
    await c.checkoutSaga.processDueTimeouts();
    expect(await state(id)).toMatchObject({ status: 'AWAITING_PAYMENT', attempts: 1 });
    expect(count(await sent(id), 'ProcessPayment')).toBe(2);

    clock.advance(T.paymentGraceMs);
    await c.checkoutSaga.processDueTimeouts();
    expect(await state(id)).toMatchObject({ status: 'CANCELLING', cancellation_reason: 'PAYMENT_TIMEOUT', awaiting: 'INVENTORY_RELEASE', payment_token: null });
    await send('InventoryReleased', { orderId: id, skus: ['MUG-BLUE'] });
    expect((await state(id)).status).toBe('CANCELLED');

    // the PSP recovers and the old payment completes
    expect(await send('PaymentSucceeded', succeeded(id))).toMatchObject({ status: 'CANCELLED', awaiting: 'REFUND', sent: ['RefundPayment'] });
    clock.advance(T.compensationMs);
    await c.checkoutSaga.processDueTimeouts();                                   // refund unanswered → re-sent
    expect(count(await sent(id), 'RefundPayment')).toBe(2);
    expect(await send('PaymentRefunded', { paymentId: 'pay_1', refundId: 'rf_1', orderId: id, amount: 3998, currency: 'EUR' }))
      .toMatchObject({ awaiting: null });
    expect((await state(id)).refund_status).toBe('DONE');
    expect(await history(id)).toEqual(['PENDING', 'AWAITING_PAYMENT', 'CANCELLING:PAYMENT_TIMEOUT', 'CANCELLED:PAYMENT_TIMEOUT', 'REFUND_REQUESTED', 'REFUNDED']);
    await assertInvariants(id);
  });

  it('reservation expired by inventory while we waited for payment → payment success becomes cancel + refund', async () => {
    const id = await placeOrder();
    await send('InventoryReserved', { orderId: id, lines: [] });
    await send('InventoryReleased', { orderId: id, skus: ['MUG-BLUE'], reason: 'RESERVATION_EXPIRED' });
    expect((await state(id)).status).toBe('AWAITING_PAYMENT');
    expect(await send('PaymentSucceeded', succeeded(id)))
      .toMatchObject({ status: 'CANCELLING', sent: ['ReleaseInventory', 'RefundPayment'] });
    await send('InventoryReleased', { orderId: id, skus: ['MUG-BLUE'] });
    expect(await state(id)).toMatchObject({ status: 'CANCELLED', cancellation_reason: 'RESERVATION_EXPIRED', awaiting: 'REFUND' });
    await assertInvariants(id);
  });

  it('an unanswered compensation is re-sent with exponential backoff, forever (and logged as an incident)', async () => {
    const id = await placeOrder();
    await send('InventoryReserved', { orderId: id, lines: [] });
    await send('PaymentFailed', { paymentId: 'p', orderId: id, reason: 'CARD_DECLINED', retryable: false });
    const deadlines = [];
    for (let i = 0; i < 6; i += 1) {
      const { rows: [s] } = await c.pool.query('SELECT deadline_at FROM checkout_sagas WHERE order_id = $1', [id]);
      deadlines.push(s.deadline_at.getTime() - clock.t);
      clock.t = s.deadline_at.getTime();
      await c.checkoutSaga.processDueTimeouts();
    }
    expect(deadlines).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000]);   // capped at 10 min
    expect(count(await sent(id), 'ReleaseInventory')).toBe(7);
    expect((await state(id)).status).toBe('CANCELLING');
  });

  it('two scheduler replicas at once: every overdue saga is handled exactly once (SKIP LOCKED)', async () => {
    const orderIds = [];
    for (let i = 0; i < 20; i += 1) orderIds.push(await placeOrder());
    clock.advance(T.reservationMs);
    const [a, b] = await Promise.all([c.checkoutSaga.processDueTimeouts(), c.checkoutSaga.processDueTimeouts()]);
    expect(a + b).toBe(20);
    const { rows } = await c.pool.query('SELECT attempts, count(*)::int AS n FROM checkout_sagas GROUP BY attempts');
    expect(rows).toEqual([{ attempts: 1, n: 20 }]);
  });
});

describe('checkout saga — crash in the middle of a step', () => {
  it('a step that fails after its decision leaves NOTHING behind; the redelivery does it once', async () => {
    const id = await placeOrder();
    let fail = true;
    const realOutbox = createOutboxRepository();
    const crashingSaga = makeCheckoutSaga({
      unitOfWork: makeUnitOfWork(c.pool), orders: createOrderRepository(c.pool), sagas: createSagaRepository(),
      outbox: { add: async (tx, m) => { await realOutbox.add(tx, m); if (fail) { fail = false; throw new Error('process killed'); } } },
      inbox: createPgInbox({ consumer: 'order-service' }), clock, ids, logger: silent, timeline: createTimelineRepository(c.pool),
    });
    const event = reply('InventoryReserved', { orderId: id, lines: [] });
    await expect(crashingSaga.handleReply(event)).rejects.toThrow('process killed');
    expect(await state(id)).toMatchObject({ status: 'PENDING', awaiting: 'INVENTORY_RESERVATION' });     // rolled back
    expect(count(await sent(id), 'ProcessPayment')).toBe(0);
    const { rows: [{ n }] } = await c.pool.query('SELECT count(*)::int AS n FROM processed_messages');
    expect(n).toBe(0);                                                                                  // inbox too

    await crashingSaga.handleReply(event);                                                              // Kafka redelivers
    expect(await state(id)).toMatchObject({ status: 'AWAITING_PAYMENT' });
    expect(count(await sent(id), 'ProcessPayment')).toBe(1);
  });
});

describe('Part 30.1 completion SLI: the saga reports each FINAL transition once, after its commit', () => {
  it('CONFIRMED once (a redelivered reply does not count twice); a timeout cancel is by the system', async () => {
    completions.length = 0;
    const id = await placeOrder();
    clock.advance(4_000);
    await send('InventoryReserved', { orderId: id, lines: [] });
    const paid = randomUUID();
    await send('PaymentSucceeded', succeeded(id), paid);
    await send('PaymentSucceeded', succeeded(id), paid);                         // redelivery
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ status: 'CONFIRMED', reason: null });
    expect((completions[0].completedAt - completions[0].placedAt) / 1000).toBe(4);
    expect(outcomeOf(completions[0])).toBe('confirmed');

    await placeOrder();
    for (let i = 0; i <= T.reservationResends; i += 1) { clock.advance(T.reservationMs); await c.checkoutSaga.processDueTimeouts(); }
    expect(completions.at(-1)).toMatchObject({ status: 'CANCELLED', reason: 'INVENTORY_TIMEOUT' });
    expect(outcomeOf(completions.at(-1))).toBe('cancelled_by_system');
    expect(outcomeOf({ status: 'CANCELLED', reason: 'CARD_DECLINED' })).toBe('cancelled_by_customer');
  });
});
