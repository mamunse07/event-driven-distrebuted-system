#!/usr/bin/env node
/**
 * Part 18.4 lab — where should the Idempotency-Key live: in PostgreSQL (same transaction as the
 * order, ShopFlow's choice) or in Redis (SET NX PX, in front of the database)?
 *
 *   1. latency of "claim key + insert order", 2 000 sequential checkouts
 *   2. the process dies AFTER claiming the key, BEFORE the order commits; the client retries
 *   3. Redis loses its data (failover to a replica that had not received the key, or a restart
 *      without persistence — simulated with FLUSHALL); the client retries an order that DID commit
 *
 *   REDIS_URL=redis://127.0.0.1:6379 ADMIN_DATABASE_URL=… node labs/part-18/idempotency-store-lab.js
 */
import pg from 'pg';
import { createClient } from 'redis';
import { randomUUID } from 'node:crypto';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `idem_store_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 5 });
await pool.query(`
  CREATE TABLE orders (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL);
  CREATE TABLE idempotency_keys (customer_id TEXT, idempotency_key TEXT, order_id TEXT NOT NULL,
                                 PRIMARY KEY (customer_id, idempotency_key));`);
const redis = createClient({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' });
await redis.connect();
const prefix = `lab18:${process.pid}:`;
class Crash extends Error {}

async function tx(work) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await work(c); await c.query('COMMIT'); return r; } catch (err) { await c.query('ROLLBACK'); throw err; } finally { c.release(); }
}

/** ShopFlow (Part 5/18): key and order in ONE PostgreSQL transaction. */
async function checkoutPg(customer, key, { crash = false } = {}) {
  const existing = await pool.query('SELECT order_id FROM idempotency_keys WHERE customer_id = $1 AND idempotency_key = $2', [customer, key]);
  if (existing.rowCount) return { status: 200, orderId: existing.rows[0].order_id, replayed: true };
  return tx(async (c) => {
    const orderId = `ord_${randomUUID()}`;
    const { rowCount } = await c.query('INSERT INTO idempotency_keys VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [customer, key, orderId]);
    if (!rowCount) return { status: 409, error: 'concurrent duplicate — replay' };
    if (crash) throw new Crash();                            // dies before COMMIT: the key goes with it
    await c.query('INSERT INTO orders VALUES ($1, $2)', [orderId, customer]);
    return { status: 202, orderId };
  });
}

/** The Redis variant: SET NX first ("in progress"), order in PostgreSQL, then store the result. */
async function checkoutRedis(customer, key, { crash = false } = {}) {
  const k = `${prefix}${customer}:${key}`;
  const claimed = await redis.set(k, 'IN_PROGRESS', { NX: true, PX: 24 * 3_600_000 });
  if (!claimed) {
    const v = await redis.get(k);
    return v === 'IN_PROGRESS' ? { status: 409, error: 'request in progress' } : { status: 200, orderId: v, replayed: true };
  }
  if (crash) throw new Crash();                              // dies after SET NX: the key stays "in progress"
  const orderId = `ord_${randomUUID()}`;
  await pool.query('INSERT INTO orders VALUES ($1, $2)', [orderId, customer]);
  await redis.set(k, orderId, { XX: true, KEEPTTL: true });
  return { status: 202, orderId };
}

// ---------------------------------------------------------------- 1. latency
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * p)];
const latency = [];
for (const [name, fn] of [['PostgreSQL (same transaction)', checkoutPg], ['Redis SET NX + PostgreSQL insert', checkoutRedis]]) {
  for (let i = 0; i < 100; i += 1) await fn('warm', randomUUID());
  const ms = [];
  for (let i = 0; i < 2_000; i += 1) { const t = performance.now(); await fn('usr_lat', randomUUID()); ms.push(performance.now() - t); }
  latency.push({ store: name, 'p50 ms': +pct(ms, 0.5).toFixed(2), 'p99 ms': +pct(ms, 0.99).toFixed(2) });
}
console.log('\n1. Claim key + insert order, 2 000 sequential checkouts (same host, no network)');
console.table(latency);

// ---------------------------------------------------------------- 2 + 3. failures
const ordersOf = async (customer) => (await pool.query('SELECT count(*)::int AS n FROM orders WHERE customer_id = $1', [customer])).rows[0].n;
const rows = [];
for (const [name, fn] of [['PostgreSQL', checkoutPg], ['Redis', checkoutRedis]]) {
  // 2. crash between claim and commit, then the client retries with the same key
  const c2 = `usr_crash_${name}`;
  const key2 = randomUUID();
  await fn(c2, key2, { crash: true }).catch((e) => { if (!(e instanceof Crash)) throw e; });
  const retry = await fn(c2, key2);
  rows.push({ store: name, scenario: 'crash after claim, client retries', 'retry answer': `${retry.status}${retry.error ? ` (${retry.error})` : ''}`, 'orders for the customer': await ordersOf(c2) });

  // 3. the key store loses data after a SUCCESSFUL checkout, then the client retries
  const c3 = `usr_loss_${name}`;
  const key3 = randomUUID();
  await fn(c3, key3);
  if (name === 'Redis') await redis.flushAll();               // failover/restart lost the key
  const again = await fn(c3, key3);
  rows.push({ store: name, scenario: 'key store lost data, client retries', 'retry answer': `${again.status}${again.replayed ? ' (replayed)' : ''}`, 'orders for the customer': await ordersOf(c3) });
}
console.log('\n2–3. Failures between the key and the order');
console.table(rows);

await redis.quit();
await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
