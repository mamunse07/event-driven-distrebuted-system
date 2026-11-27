import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createTokenSealer } from '../../src/adapters/persistence/token-sealer.js';
import { createSagaRepository } from '../../src/adapters/persistence/saga.repository.js';
import { backfillPaymentTokens } from '../../../../tools/payment-token-backfill.js';

/*
 * Part 28.3/28.5 — the payment token's expand-and-contract, with three "versions" of the writer on one
 * database: 0.27 (raw SQL, knows only payment_token), 0.28 ('dual') and 0.29 ('encrypted').
 */
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `order_token_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };
const fakeCatalog = { async getPricesForSkus(skus) { return new Map(skus.map((s) => [s, { name: s, priceMinor: 1999, currency: 'EUR' }])); } };
const KEY = randomBytes(32);
const sealer = createTokenSealer(KEY);
let admin;
let c;

const config = (extra = {}) => loadConfig({
  NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL, PRODUCT_SERVICE_URL: 'http://unused.local',
  JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks', PAYMENT_TOKEN_KEY: KEY.toString('base64'), ...extra,
});
const row = async (orderId) => (await c.pool.query('SELECT payment_token, payment_token_enc FROM checkout_sagas WHERE order_id = $1', [orderId])).rows[0];
async function placeOrder(container = c) {
  const { order } = await container.useCases.placeOrder({
    customerId: 'usr_1', idempotencyKey: randomUUID(), contactEmail: 'kunde@example.com',
    context: { correlationId: 'corr', requestId: 'req' },
    request: {
      currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 1 }], paymentToken: 'tok_4242',
      shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
    },
  });
  return order.id;
}
async function inTx(fn) {
  const client = await c.pool.connect();
  try { await client.query('BEGIN'); const r = await fn(client); await client.query('COMMIT'); return r; } finally { client.release(); }
}

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  c = buildContainer(config(), { logger: silent, catalog: fakeCatalog, jwks: {} });
});
beforeEach(async () => { await c.pool.query('TRUNCATE order_timeline, checkout_sagas, processed_messages, outbox, idempotency_keys, order_lines, orders'); });
afterAll(async () => {
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.end();
});

describe('Part 28.3 token sealer', () => {
  it('round-trips, is bound to the order id, detects tampering, never repeats a blob', () => {
    const a = sealer.seal('tok_4242', 'ord_1');
    expect(sealer.open(a, 'ord_1')).toBe('tok_4242');
    expect(() => sealer.open(a, 'ord_2')).toThrow();                    // copied into another saga's row
    const t = Buffer.from(a); t[20] ^= 1;
    expect(() => sealer.open(t, 'ord_1')).toThrow();
    expect(sealer.seal('tok_4242', 'ord_1').equals(a)).toBe(false);     // random IV
    expect(a.includes(Buffer.from('tok_4242'))).toBe(false);
  });
});

describe('Part 28.3/28.5 payment token: expand-and-contract with several versions running', () => {
  it('0.28 (dual) writes both columns: a 0.27 pod can still read the plaintext; 0.28 reads the blob', async () => {
    const id = await placeOrder();
    const r = await row(id);
    expect(r.payment_token).toBe('tok_4242');
    expect(sealer.open(r.payment_token_enc, id)).toBe('tok_4242');
    expect((await inTx((tx) => c.sagas.get(tx, id))).paymentToken).toBe('tok_4242');
  });

  it('a 0.27 pod WIPES the plaintext and knows nothing of the blob → the migration-007 trigger wipes the blob too', async () => {
    const id = await placeOrder();
    await c.pool.query('UPDATE checkout_sagas SET payment_token = NULL, attempts = attempts + 1 WHERE order_id = $1', [id]);   // 0.27's save()
    expect(await row(id)).toEqual({ payment_token: null, payment_token_enc: null });
  });

  it('0.29 (encrypted) writes no plaintext, and nulls the plaintext of a 0.28 row it saves — WITHOUT the trigger firing', async () => {
    const v29 = createSagaRepository({ sealer, tokenStorage: 'encrypted' });
    const id = await placeOrder();                                       // written by 0.28: both columns
    await inTx(async (tx) => { const s = await v29.get(tx, id); s.attempts += 1; await v29.save(tx, s); });
    const r = await row(id);
    expect(r.payment_token).toBeNull();
    expect(sealer.open(r.payment_token_enc, id)).toBe('tok_4242');      // fresh blob → not mistaken for a 0.27 wipe
    const c29 = buildContainer(config({ PAYMENT_TOKEN_STORAGE: 'encrypted' }), { logger: silent, catalog: fakeCatalog, jwks: {}, pool: c.pool });
    const id2 = await placeOrder(c29);
    expect((await row(id2)).payment_token).toBeNull();
  });

  it('0.27 rows (plaintext only) are read by 0.28; the backfill seals them, and with --clear-plaintext removes the plaintext', async () => {
    const ids = [];
    for (let i = 0; i < 7; i += 1) {
      const id = await placeOrder();
      await c.pool.query('UPDATE checkout_sagas SET payment_token_enc = NULL WHERE order_id = $1', [id]);   // as 0.27 inserted it
      ids.push(id);
    }
    expect((await inTx((tx) => c.sagas.get(tx, ids[0]))).paymentToken).toBe('tok_4242');
    expect(await backfillPaymentTokens(c.pool, sealer, { batch: 3 })).toEqual({ sealed: 7, cleared: 0 });
    expect(await backfillPaymentTokens(c.pool, sealer, { batch: 3 })).toEqual({ sealed: 0, cleared: 0 });   // idempotent
    expect(await backfillPaymentTokens(c.pool, sealer, { batch: 3, clearPlaintext: true })).toEqual({ sealed: 0, cleared: 7 });
    for (const id of ids) {
      const r = await row(id);
      expect(r.payment_token).toBeNull();
      expect(sealer.open(r.payment_token_enc, id)).toBe('tok_4242');    // the blob survived the clear (fresh seal)
    }
  });

  it('startup gate: a release whose migration has not run reports schema "behind" and is not ready', async () => {
    const ahead = buildContainer(config(), { logger: silent, catalog: fakeCatalog, jwks: {}, pool: c.pool, requiredMigrations: ['999_from_the_future'] });
    expect(await ahead.readiness()).toEqual({ ready: false, checks: { database: 'ok', schema: 'behind' } });
    expect(await c.readiness()).toEqual({ ready: true, checks: { database: 'ok', schema: 'ok' } });
  });
});
