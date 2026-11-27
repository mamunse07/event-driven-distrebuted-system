#!/usr/bin/env node
/**
 * Part 27.5 lab — a HOT ROW: a flash sale on one SKU.
 *
 *   A. The real inventory-service handler (inbox + row lock + reservation + outbox in one transaction):
 *      400 ReserveInventory commands, 40 at a time — all for ONE SKU, then spread over 50 SKUs.
 *      Correct either way (Part 26.3); the question is throughput.
 *   B. Why: the row lock is held for the whole transaction. Raw SQL, 2 000 reservations, 40 at a time:
 *        1. conditional UPDATE, autocommit          (lock held for one statement)
 *        2. the same UPDATE inside a transaction that does 3 ms of other work after it
 *        3. like 2, but the SKU's stock split over 8 rows ("buckets"); each reservation picks one
 *
 *   node labs/part-27/hotrow-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createCommand } from '@shopflow/messaging';
import { loadConfig } from '../../services/inventory-service/src/config.js';
import { buildContainer } from '../../services/inventory-service/src/container.js';
import { migrate } from '../../services/inventory-service/src/adapters/persistence/migrate.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `hotrow_lab_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
await migrate(DATABASE_URL, quiet);

async function runConcurrent(total, concurrency, fn) {
  const lat = [];
  let next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < total) {
      const i = next; next += 1;
      const s = performance.now();
      await fn(i);
      lat.push(performance.now() - s);
    }
  }));
  const ms = performance.now() - t0;
  return { 'per second': Math.round((total * 1000) / ms), 'p50 ms': Math.round(pct(lat, 0.5)), 'p99 ms': Math.round(pct(lat, 0.99)) };
}

// ---- A. the real handler
const c = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: 'i', JWT_AUDIENCE: 'a', JWKS_URL: 'http://unused.local/jwks', DATABASE_POOL_MAX: '40' }), { logger: quiet, jwks: {} });
const ctx = { requestId: 'lab', correlationId: 'lab' };
const SKUS = Array.from({ length: 50 }, (_, i) => `SKU-${String(i).padStart(2, '0')}`);
await c.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_lab', variants: SKUS.map((sku) => ({ sku })) } });
for (const sku of SKUS) await c.useCases.adjustStock({ sku, delta: 100_000, reason: 'RECEIVED', actor: 'ops', context: ctx });
const reserve = (sku, i) => c.commandHandlers.reserveInventory(createCommand({
  id: randomUUID(), type: 'ReserveInventory', sentAt: new Date().toISOString(), sender: 'order-service', correlationId: 'c',
  payload: { orderId: `ord_${sku}_${i}_${randomUUID().slice(0, 8)}`, lines: [{ sku, quantity: 1 }] },
}));
const a = [
  { load: '400 reservations, ONE SKU (flash sale)', ...(await runConcurrent(400, 40, (i) => reserve('SKU-00', i))) },
  { load: '400 reservations over 50 SKUs', ...(await runConcurrent(400, 40, (i) => reserve(SKUS[i % 50], i))) },
];
console.log('A. inventory-service reserveInventory (real handler, real PostgreSQL), 40 at a time');
console.table(a);
await c.pool.end();

// ---- B. lock hold time and buckets
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 40 });
pool.on('error', () => {});
await pool.query('CREATE TABLE hot (sku TEXT, bucket INT, available INT NOT NULL, PRIMARY KEY (sku, bucket))');
async function variant(buckets, holdMs, autocommit) {
  await pool.query('TRUNCATE hot');
  await pool.query('INSERT INTO hot SELECT $1, b, $2 FROM generate_series(0, $3 - 1) b', ['FLASH', Math.ceil(100_000 / buckets), buckets]);
  return runConcurrent(2_000, 40, async (i) => {
    const bucket = i % buckets;
    if (autocommit) { await pool.query('UPDATE hot SET available = available - 1 WHERE sku = $1 AND bucket = $2 AND available >= 1', ['FLASH', bucket]); return; }
    const cl = await pool.connect();
    try {
      await cl.query('BEGIN');
      await cl.query('UPDATE hot SET available = available - 1 WHERE sku = $1 AND bucket = $2 AND available >= 1', ['FLASH', bucket]);
      await sleep(holdMs);                                          // the rest of the transaction: inbox, reservation row, outbox
      await cl.query('COMMIT');
    } finally { cl.release(); }
  });
}
const b = [
  { variant: '1. one row, UPDATE alone (autocommit)', ...(await variant(1, 0, true)) },
  { variant: '2. one row, UPDATE + 3 ms more in the transaction', ...(await variant(1, 3, false)) },
  { variant: '3. 8 buckets, UPDATE + 3 ms more in the transaction', ...(await variant(8, 3, false)) },
];
console.log('\nB. 2 000 reservations of one SKU, 40 at a time — how long the row lock is held decides the ceiling');
console.table(b);

await pool.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
