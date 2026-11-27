#!/usr/bin/env node
/**
 * Part 28.5 lab — a ROLLING DEPLOY: two releases of order-service handle the SAME sagas at the same time.
 *
 * 0.27 stores the PSP token in plaintext (payment_token). The new release stores it encrypted. During the
 * rollout every saga step (place order → InventoryReserved → PaymentSucceeded) may land on either version.
 * 300 checkouts, every step on a random version (half the pods are new), each with its own token.
 *
 *   A. "big bang": the new release writes ONLY the blob (no expand phase) — also what a rollback from 0.29 to 0.27 looks like
 *   B. expand phase (dual write), but without the migration-007 trigger
 *   C. expand phase (dual write) + trigger — what Part 28 ships as 0.28
 *
 * Counted: saga steps that failed (in production: retries, then the DLQ, and a stuck checkout), ProcessPayment
 * commands with a wrong token, and finished sagas whose token SURVIVED the wipe (ADR-016: ≤ 16 min).
 *   node labs/part-28/mixed-version-lab.js
 */
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { createEvent } from '@shopflow/messaging';
import { loadConfig } from '../../services/order-service/src/config.js';
import { buildContainer } from '../../services/order-service/src/container.js';
import { migrate } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { createTokenSealer } from '../../services/order-service/src/adapters/persistence/token-sealer.js';
import { createSagaRepository } from '../../services/order-service/src/adapters/persistence/saga.repository.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const N = 300;
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const catalog = { async getPricesForSkus(skus) { return new Map(skus.map((s) => [s, { name: s, priceMinor: 1999, currency: 'EUR' }])); } };
const KEY = randomBytes(32);
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();

async function run(label, newStorage, { trigger }) {
  const db = `mixed_version_lab_${process.pid}_${newStorage}_${trigger ? 't' : 'n'}`;
  await admin.query(`CREATE DATABASE ${db}`);
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${db}`);
  await migrate(url, quiet);
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: url, PRODUCT_SERVICE_URL: 'http://unused.local', JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks', PAYMENT_TOKEN_KEY: KEY.toString('base64') });
  const oldPod = buildContainer(config, { logger: quiet, catalog, jwks: {}, sagas: createSagaRepository() });          // 0.27
  const newPod = buildContainer(config, { logger: quiet, catalog, jwks: {}, pool: oldPod.pool,
    sagas: createSagaRepository({ sealer: createTokenSealer(KEY), tokenStorage: newStorage }) });
  if (!trigger) await oldPod.pool.query('DROP TRIGGER checkout_sagas_wipe_token_enc ON checkout_sagas');
  const pod = () => (Math.random() < 0.5 ? oldPod : newPod);
  const reply = (type, payload) => createEvent({ id: randomUUID(), type, occurredAt: new Date().toISOString(), producer: 'lab', aggregateType: 'X', aggregateId: payload.orderId, correlationId: 'c', payload });

  let failedSteps = 0;
  const errors = new Map();
  const step = async (fn) => {
    try { await fn(); return true; } catch (err) {
      failedSteps += 1;
      const k = err.message.replace(/ord_\w+/, 'ord_…');
      errors.set(k, (errors.get(k) ?? 0) + 1);
      return false;
    }
  };
  const tokens = new Map();
  for (let i = 0; i < N; i += 1) {
    const token = `tok_${i}_${randomUUID().slice(0, 8)}`;
    const { order } = await pod().useCases.placeOrder({
      customerId: 'usr_1', idempotencyKey: randomUUID(), contactEmail: 'k@example.com', context: { correlationId: 'c', requestId: 'r' },
      request: { currency: 'EUR', items: [{ sku: 'MUG', quantity: 1 }], paymentToken: token,
        shippingAddress: { recipientName: 'A B', line1: 'S 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } },
    });
    tokens.set(order.id, token);
    if (!(await step(() => pod().checkoutSaga.handleReply(reply('InventoryReserved', { orderId: order.id, lines: [] }))))) continue;
    await step(() => pod().checkoutSaga.handleReply(reply('PaymentSucceeded', { paymentId: `pay_${i}`, orderId: order.id, amount: 1999, currency: 'EUR', providerRef: 'pf' })));
  }
  const { rows: sent } = await oldPod.pool.query("SELECT envelope->'payload'->>'orderId' AS o, envelope->'payload'->>'paymentToken' AS t FROM outbox WHERE message_type = 'ProcessPayment'");
  const wrong = sent.filter((r) => tokens.get(r.o) !== r.t).length;
  const { rows: [left] } = await oldPod.pool.query(
    `SELECT count(*) FILTER (WHERE o.status = 'CONFIRMED')::int AS confirmed,
            count(*) FILTER (WHERE s.awaiting IS NULL AND (s.payment_token IS NOT NULL OR s.payment_token_enc IS NOT NULL))::int AS survived
       FROM orders o JOIN checkout_sagas s ON s.order_id = o.id`);
  await oldPod.pool.end();
  await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);
  return {
    variant: label, checkouts: N, confirmed: left.confirmed, 'failed saga steps': failedSteps,
    'ProcessPayment with a wrong token': wrong, 'finished sagas still holding a token': left.survived,
    'first error': [...errors.keys()][0] ?? '—',
  };
}

const rows = [
  await run('A. big bang: new = blob only', 'encrypted', { trigger: true }),
  await run('B. expand (dual), no trigger', 'dual', { trigger: false }),
  await run('C. expand (dual) + trigger = 0.28', 'dual', { trigger: true }),
];
await admin.end();
console.log(`Rolling deploy: 0.27 and the new release handle the same ${N} checkouts, every step on a random version`);
console.table(rows);
