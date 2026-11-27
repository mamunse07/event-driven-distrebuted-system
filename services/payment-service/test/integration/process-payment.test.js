// Part 10.7 case study on REAL PostgreSQL: "payment succeeded, consumer crashed before ACK".
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { createCommand, PoisonMessageError } from '@shopflow/messaging';
import { assertEnvelopeMatchesContract } from '@shopflow/contracts';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createFakePayFast } from '../../src/adapters/psp/fake-payfast.js';
import { PspUnavailableError } from '../../src/adapters/psp/errors.js';
import { toHandler, toRefundHandler } from '../../src/adapters/messaging/command-consumers.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `payment_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };

let admin;
let c;
let psp;
let handle;

const processPaymentCmd = (orderId, { amount = 99900, token = 'tok_ok', id = randomUUID() } = {}) => createCommand({
  id, type: 'ProcessPayment', sentAt: new Date().toISOString(), sender: 'order-service', correlationId: `corr-${orderId}`,
  payload: { orderId, amount, currency: 'EUR', paymentToken: token },
});
/** What the broker does after a crash: deliver the SAME message (same messageId) again. */
const redeliver = (cmd) => handle(structuredClone(cmd));
const outboxTypes = async (orderId) => (await c.pool.query(
  `SELECT message_type FROM outbox WHERE routing_key = $1 ORDER BY created_at, message_type`, [orderId])).rows.map((r) => r.message_type);
const payment = async (orderId) => (await c.payments.findByOrderId(c.pool, orderId))?.toSnapshot();

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
});
beforeEach(async () => {
  if (c) await c.pool.end();
  psp = createFakePayFast();
  c = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL }), { logger: silent, psp });
  handle = toHandler(c.processPayment);
  await c.pool.query('TRUNCATE payments, outbox, processed_messages');
});
afterAll(async () => {
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

describe('ProcessPayment — happy paths', () => {
  it('charges once and writes PaymentInitiated + PaymentSucceeded', async () => {
    const result = await handle(processPaymentCmd('ord_1'));
    expect(result).toMatchObject({ status: 'SUCCEEDED', replayed: false });
    expect(psp.chargedCount('ord_1')).toBe(1);
    expect(await payment('ord_1')).toMatchObject({ status: 'SUCCEEDED', amount: 99900 });
    expect(await outboxTypes('ord_1')).toEqual(['PaymentInitiated', 'PaymentSucceeded']);
  });

  it('a decline is a business outcome: PaymentFailed, no money moved, message acked', async () => {
    await handle(processPaymentCmd('ord_2', { token: 'tok_insufficient_funds' }));
    expect(psp.chargedCount('ord_2')).toBe(0);
    expect(await payment('ord_2')).toMatchObject({ status: 'FAILED', failureReason: 'INSUFFICIENT_FUNDS' });
    expect(await outboxTypes('ord_2')).toEqual(['PaymentInitiated', 'PaymentFailed']);
  });
});

describe('ProcessPayment — the crash windows', () => {
  it('PSP charged, response lost (crash/timeout before T2) → redelivery charges NOTHING extra', async () => {
    const cmd = processPaymentCmd('ord_3');
    psp.failNext({ afterCharge: true });                      // money moved, we never heard
    await expect(handle(cmd)).rejects.toBeInstanceOf(PspUnavailableError); // → transient → retry
    expect(await payment('ord_3')).toMatchObject({ status: 'INITIATED' });   // durable marker survived

    await redeliver(cmd);
    expect(psp.chargedCount('ord_3')).toBe(1);               // ← the whole point
    expect(await payment('ord_3')).toMatchObject({ status: 'SUCCEEDED' });
    expect(await outboxTypes('ord_3')).toEqual(['PaymentInitiated', 'PaymentSucceeded']);
  });

  it('crash after T2 commit, before ACK → redelivery is an inbox duplicate, PSP not even called', async () => {
    const cmd = processPaymentCmd('ord_4');
    await handle(cmd);
    let pspCalls = 0;
    const original = psp.charge;
    psp.charge = async (req) => { pspCalls += 1; return original(req); };
    expect(await redeliver(cmd)).toEqual({ duplicate: true });
    expect(pspCalls).toBe(0);
    expect(await outboxTypes('ord_4')).toEqual(['PaymentInitiated', 'PaymentSucceeded']);
  });

  it('saga re-sends (NEW messageId, same order) → same answer again, no new charge', async () => {
    await handle(processPaymentCmd('ord_5'));
    const again = await handle(processPaymentCmd('ord_5'));
    expect(again).toMatchObject({ status: 'SUCCEEDED', replayed: true });
    expect(psp.chargedCount('ord_5')).toBe(1);
    expect(await outboxTypes('ord_5')).toEqual(['PaymentInitiated', 'PaymentSucceeded', 'PaymentSucceeded']);
  });

  it('two deliveries at the same time → one charge, both get an answer', async () => {
    const cmd = processPaymentCmd('ord_6');
    const results = await Promise.all([handle(cmd), handle(structuredClone(cmd))]);
    expect(psp.chargedCount('ord_6')).toBe(1);
    expect(results.filter((r) => r.duplicate)).toHaveLength(1);
  });

  it('PSP down before charging → retry later succeeds with the same key', async () => {
    const cmd = processPaymentCmd('ord_7');
    psp.failNext({ beforeCharge: true });
    await expect(handle(cmd)).rejects.toBeInstanceOf(PspUnavailableError);
    await redeliver(cmd);
    expect(psp.chargedCount('ord_7')).toBe(1);
  });
});

describe('ProcessPayment — poison', () => {
  it('same order, different amount → poison (a human must look), no charge', async () => {
    await handle(processPaymentCmd('ord_8'));
    await expect(handle(processPaymentCmd('ord_8', { amount: 100 }))).rejects.toBeInstanceOf(PoisonMessageError);
    expect(psp.chargedCount('ord_8')).toBe(1);
  });

  it('invalid payload → poison, and the error never contains the token', async () => {
    const bad = processPaymentCmd('ord_9', { token: 'tok_secret_value' });
    bad.payload.amount = -5;
    const err = await handle(bad).catch((e) => e);
    expect(err).toBeInstanceOf(PoisonMessageError);
    expect(err.message).not.toContain('tok_secret_value');
  });
});

describe('the naive handler, for contrast', () => {
  it('without the INITIATED marker + idempotency key, the same crash charges twice', async () => {
    const naivePsp = createFakePayFast({ supportsIdempotency: false });
    const naive = async (cmd) => naivePsp.charge({ idempotencyKey: randomUUID(), ...cmd.payload }); // then write DB…
    const cmd = processPaymentCmd('ord_10');
    naivePsp.failNext({ afterCharge: true });
    await naive(cmd).catch(() => {});        // crashed before recording anything
    await naive(cmd);                         // redelivery
    expect(naivePsp.ledger).toHaveLength(2);  // the customer was charged twice
  });
});

describe('producer contract (Part 14)', () => {
  it('PaymentInitiated, PaymentSucceeded and PaymentFailed in the outbox match their contracts strictly', async () => {
    await handle(processPaymentCmd('ord_c1'));
    await handle(processPaymentCmd('ord_c2', { token: 'tok_expired' }));
    const { rows } = await c.pool.query('SELECT message_type, envelope FROM outbox');
    expect(new Set(rows.map((r) => r.message_type))).toEqual(new Set(['PaymentInitiated', 'PaymentSucceeded', 'PaymentFailed']));
    for (const r of rows) expect(() => assertEnvelopeMatchesContract(r.envelope), r.message_type).not.toThrow();
  });
});

describe('RefundPayment — compensation of a late payment (Part 16)', () => {
  const refundCmd = (orderId, paymentId, { amount = 99900, id = randomUUID() } = {}) => createCommand({
    id, type: 'RefundPayment', sentAt: new Date().toISOString(), sender: 'order-service', correlationId: `corr-${orderId}`,
    payload: { orderId, paymentId, amount, reason: 'ORDER_CANCELLED' },
  });
  const refund = (cmd) => toRefundHandler(c.refundPayment)(cmd);

  it('refunds once: REFUNDED, PaymentRefunded, net money moved = 0', async () => {
    await handle(processPaymentCmd('ord_r1'));
    const { id } = await payment('ord_r1');
    expect(await refund(refundCmd('ord_r1', id))).toMatchObject({ status: 'REFUNDED', replayed: false });
    expect(await payment('ord_r1')).toMatchObject({ status: 'REFUNDED', refundId: expect.stringMatching(/^rf_/) });
    expect(psp.netCharged('ord_r1')).toBe(0);
    expect(await outboxTypes('ord_r1')).toContain('PaymentRefunded');
    const { rows: [row] } = await c.pool.query("SELECT envelope FROM outbox WHERE message_type = 'PaymentRefunded'");
    expect(() => assertEnvelopeMatchesContract(row.envelope)).not.toThrow();
  });

  it('redelivery, a re-sent command and a PSP timeout after refunding never refund twice', async () => {
    await handle(processPaymentCmd('ord_r2'));
    const { id } = await payment('ord_r2');
    psp.failNext({ afterCharge: true });                                    // refunded, response lost
    const cmd = refundCmd('ord_r2', id);
    await expect(refund(cmd)).rejects.toThrow(PspUnavailableError);         // transient → retry
    await refund(structuredClone(cmd));                                      // same messageId
    expect(await refund(structuredClone(cmd))).toEqual({ duplicate: true });
    expect(await refund(refundCmd('ord_r2', id))).toMatchObject({ status: 'REFUNDED', replayed: true });   // saga re-sent it
    expect(psp.netCharged('ord_r2')).toBe(0);
    expect(psp.ledger.filter((e) => e.amount < 0)).toHaveLength(1);
  });

  it('a payment still in flight is retried later; a failed one has nothing to refund (poison)', async () => {
    psp.failNext({ beforeCharge: true });
    await expect(handle(processPaymentCmd('ord_r3'))).rejects.toThrow(PspUnavailableError);   // stays INITIATED
    const { id } = await payment('ord_r3');
    await expect(refund(refundCmd('ord_r3', id))).rejects.toThrow(/no outcome yet/);
    await expect(refund(refundCmd('ord_r3', id))).rejects.not.toBeInstanceOf(PoisonMessageError);

    await handle(processPaymentCmd('ord_r4', { token: 'tok_declined' }));
    const failed = await payment('ord_r4');
    await expect(refund(refundCmd('ord_r4', failed.id))).rejects.toBeInstanceOf(PoisonMessageError);
  });
});

describe('Part 25.2 — circuit breaker around PayFast', () => {
  it('after repeated PSP outages the circuit opens: commands fail fast as "unknown outcome", PayFast is not called; it recovers half-open', async () => {
    const real = createFakePayFast();
    let calls = 0;
    const counting = { ...real, charge: (r) => { calls += 1; return real.charge(r); } };
    const cc = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL }), { logger: silent, psp: counting, pspCircuit: { volumeThreshold: 3, resetTimeout: 200 } });
    const h = toHandler(cc.processPayment);
    for (let i = 0; i < 3; i += 1) {
      real.failNext({ beforeCharge: true });
      await expect(h(processPaymentCmd(`ord_cb_${i}`))).rejects.toBeInstanceOf(PspUnavailableError);
    }
    expect(cc.pspCircuit.state).toBe('open');
    const t0 = performance.now();
    await expect(h(processPaymentCmd('ord_cb_3'))).rejects.toThrow(/circuit open/);
    expect(performance.now() - t0).toBeLessThan(100);               // T1 only; no PSP wait
    expect(calls).toBe(3);                                          // the 4th never reached PayFast
    expect(await payment('ord_cb_3')).toMatchObject({ status: 'INITIATED' });   // reconciliation / retry settle it

    await new Promise((r) => { setTimeout(r, 250); });               // → half-open: one trial call
    expect(await h(processPaymentCmd('ord_cb_3'))).toMatchObject({ status: 'SUCCEEDED' });
    expect(cc.pspCircuit.state).toBe('closed');
    expect(real.chargedCount('ord_cb_3')).toBe(1);
    cc.pspCircuit.shutdown();
    await cc.pool.end();
  });

  it('declined cards do not open the circuit: a decline is an answer, not an outage', async () => {
    const cc = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL }), { logger: silent, psp: createFakePayFast(), pspCircuit: { volumeThreshold: 3 } });
    const h = toHandler(cc.processPayment);
    for (let i = 0; i < 6; i += 1) await h(processPaymentCmd(`ord_dc_${i}`, { token: 'tok_declined' }));
    expect(cc.pspCircuit.state).toBe('closed');
    cc.pspCircuit.shutdown();
    await cc.pool.end();
  });
});
