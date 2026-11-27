// Part 18.3 — PayFast webhooks and reconciliation against REAL PostgreSQL, through the real HTTP app.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createCommand } from '@shopflow/messaging';
import { assertEnvelopeMatchesContract } from '@shopflow/contracts';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createFakePayFast } from '../../src/adapters/psp/fake-payfast.js';
import { signWebhook } from '../../src/adapters/psp/webhook-signature.js';
import { toHandler } from '../../src/adapters/messaging/command-consumers.js';
import { createHttpApp } from '../../src/adapters/http/app.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `payment_psp_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const SECRET = 'whsec_test_0123456789abcdef';
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };

let admin;
let c;
let psp;
let app;
let handle;
const clock = { t: Date.parse('2026-10-09T10:00:00Z'), now() { return new Date(this.t); } };

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
});
beforeEach(async () => {
  if (c) await c.pool.end();
  psp = createFakePayFast();
  c = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL }), { logger: silent, psp, clock });
  app = createHttpApp({ logger: silent, pspOutcomes: c.pspOutcomes, readiness: c.readiness, webhookSecret: SECRET });
  handle = toHandler(c.processPayment);
  await c.pool.query('TRUNCATE payments, outbox, processed_messages, psp_webhook_events');
});
afterAll(async () => {
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

const cmd = (orderId, token = 'tok_ok') => createCommand({
  id: randomUUID(), type: 'ProcessPayment', sentAt: new Date().toISOString(), sender: 'order-service', correlationId: `corr-${orderId}`,
  payload: { orderId, amount: 4897, currency: 'EUR', paymentToken: token },
});
const deliver = (event, { secret = SECRET, timestamp, body } = {}) => {
  const raw = body ?? JSON.stringify(event);
  return request(app).post('/webhooks/payfast').set('content-type', 'application/json')
    .set('payfast-signature', signWebhook(raw, secret, timestamp)).send(raw);
};
const payment = async (orderId) => (await c.payments.findByOrderId(c.pool, orderId))?.toSnapshot();
const outcomes = async (orderId) => (await c.pool.query(
  "SELECT message_type, envelope FROM outbox WHERE routing_key = $1 AND message_type IN ('PaymentSucceeded', 'PaymentFailed') ORDER BY seq", [orderId])).rows;

/** "Our call timed out but PayFast charged": the payment stays INITIATED, PayFast has a webhook ready. */
async function chargedButResponseLost(orderId, token = 'tok_ok') {
  psp.failNext({ afterCharge: true });
  await expect(handle(cmd(orderId, token))).rejects.toThrow(/timeout/);
  expect((await payment(orderId)).status).toBe('INITIATED');
  return psp.webhooks.at(-1);
}

describe('PayFast webhooks', () => {
  it('a signed webhook finalises a payment whose response was lost; the outcome event is written once', async () => {
    const event = await chargedButResponseLost('ord_w1');
    const res = await deliver(event);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ outcome: 'applied' });
    expect(await payment('ord_w1')).toMatchObject({ status: 'SUCCEEDED', providerRef: event.data.providerRef });
    const out = await outcomes('ord_w1');
    expect(out.map((r) => r.message_type)).toEqual(['PaymentSucceeded']);
    expect(() => assertEnvelopeMatchesContract(out[0].envelope)).not.toThrow();

    // the redelivered ProcessPayment (RabbitMQ retry) now finds a final payment: answers again, no new charge
    await handle(cmd('ord_w1'));
    expect(psp.chargedCount('ord_w1')).toBe(1);
  });

  it('the same event twice → second is a no-op (dedup by PayFast event id)', async () => {
    const event = await chargedButResponseLost('ord_w2');
    await deliver(event);
    const again = await deliver(event);
    expect(again.body).toEqual({ outcome: 'duplicate' });
    expect(await outcomes('ord_w2')).toHaveLength(1);
  });

  it('a webhook AFTER our own reply finalised the payment: already_final, nothing written', async () => {
    await handle(cmd('ord_w3'));
    const res = await deliver(psp.webhooks.at(-1));
    expect(res.body).toEqual({ outcome: 'already_final' });
    expect(await outcomes('ord_w3')).toHaveLength(1);
  });

  it('a decline webhook fails the payment with the PSP\'s reason', async () => {
    const event = await chargedButResponseLost('ord_w4', 'tok_insufficient_funds');
    await deliver(event);
    expect(await payment('ord_w4')).toMatchObject({ status: 'FAILED', failureReason: 'INSUFFICIENT_FUNDS' });
  });

  it('rejects forged, tampered and replayed-too-late webhooks with 400 and changes nothing', async () => {
    const event = await chargedButResponseLost('ord_w5');
    expect((await deliver(event, { secret: 'whsec_attacker_0123456789' })).status).toBe(400);
    const tampered = JSON.stringify({ ...event, data: { ...event.data, amount: 1 } });
    const res = await request(app).post('/webhooks/payfast').set('content-type', 'application/json')
      .set('payfast-signature', signWebhook(JSON.stringify(event), SECRET)).send(tampered);
    expect(res.status).toBe(400);
    expect((await deliver(event, { timestamp: Math.floor(Date.now() / 1000) - 3_600 })).status).toBe(400);
    expect((await payment('ord_w5')).status).toBe('INITIATED');
    const { rows: [{ n }] } = await c.pool.query('SELECT count(*)::int AS n FROM psp_webhook_events');
    expect(n).toBe(0);
  });
});

describe('reconciliation', () => {
  const tenMinutes = 10 * 60_000;
  const ageAll = () => c.pool.query("UPDATE payments SET updated_at = updated_at - interval '11 minutes'");

  it('settles stuck INITIATED payments with what PayFast knows; young ones are left alone', async () => {
    await chargedButResponseLost('ord_r1');                                // PayFast charged
    psp.failNext({ beforeCharge: true });                                  // PayFast never saw it
    await expect(handle(cmd('ord_r2'))).rejects.toThrow(/timeout/);
    await chargedButResponseLost('ord_r3', 'tok_expired');                 // PayFast declined

    expect(await c.pspOutcomes.reconcile({ olderThanMs: tenMinutes })).toMatchObject({ checked: 0 });
    await ageAll();
    expect(await c.pspOutcomes.reconcile({ olderThanMs: tenMinutes })).toEqual({ checked: 3, succeeded: 1, failed: 1, notFound: 1 });
    expect(await payment('ord_r1')).toMatchObject({ status: 'SUCCEEDED' });
    expect(await payment('ord_r2')).toMatchObject({ status: 'FAILED', failureReason: 'PROVIDER_ERROR' });
    expect(await payment('ord_r3')).toMatchObject({ status: 'FAILED', failureReason: 'CARD_EXPIRED' });
    for (const id of ['ord_r1', 'ord_r2', 'ord_r3']) expect(await outcomes(id)).toHaveLength(1);
  });

  it('a DLQ replay after reconciliation finds the payment final: answers again, never charges', async () => {
    psp.failNext({ beforeCharge: true });
    const first = cmd('ord_r4');
    await expect(handle(first)).rejects.toThrow(/timeout/);
    await ageAll();
    await c.pspOutcomes.reconcile({ olderThanMs: tenMinutes });
    await handle({ ...first, messageId: randomUUID() });                   // replayed from the DLQ
    expect(psp.chargedCount('ord_r4')).toBe(0);
    expect((await outcomes('ord_r4')).map((r) => r.message_type)).toEqual(['PaymentFailed', 'PaymentFailed']);
  });

  it('webhook and reconciliation race for the same payment: exactly one outcome event', async () => {
    const event = await chargedButResponseLost('ord_r5');
    await ageAll();
    await Promise.all([deliver(event), c.pspOutcomes.reconcile({ olderThanMs: tenMinutes })]);
    expect(await outcomes('ord_r5')).toHaveLength(1);
    expect((await payment('ord_r5')).status).toBe('SUCCEEDED');
  });
});
