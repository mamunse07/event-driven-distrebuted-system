#!/usr/bin/env node
/**
 * Part 21.5 lab — a Redis lock is a LEASE, and a paused process does not know its lease expired.
 *
 * Job: "apply the supplier's price file to SKU X" — only one worker at a time. Lease 200 ms.
 * Worker A takes the lock, then PAUSES 400 ms (stop-the-world GC, VM migration, a slow disk —
 * the process cannot tell). The lease expires; worker B takes the lock and writes. A wakes up and
 * writes too. Fifty randomised rounds (pauses 0–400 ms) per variant:
 *
 *   1. SET NX PX + DEL                    the common snippet
 *   2. SET NX PX + compare-and-delete     release only your own lock (Lua)
 *   3. 2 + FENCING TOKEN                  INCR gives every holder a growing number; the STORAGE
 *                                         (PostgreSQL) refuses writes with an older token
 *   4. PostgreSQL advisory lock           session-bound, no expiry (ShopFlow's outbox leader, Part 17)
 *
 * Counted: rounds where two workers believed they held the lock at once, and rounds where a write
 * from an expired holder reached the database AFTER a newer holder's write (lost update).
 *
 *   REDIS_URL=redis://127.0.0.1:6379 ADMIN_DATABASE_URL=… node labs/part-21/lock-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis } from '@shopflow/cache';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `lock_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 10 });
await pool.query('CREATE TABLE prices (sku TEXT PRIMARY KEY, price INT NOT NULL, fence BIGINT NOT NULL DEFAULT 0, writer TEXT)');
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const redis = createRedis({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', logger: quiet });
redis.start();
for (let i = 0; i < 100 && !redis.isReady; i += 1) await sleep(20);
const c = redis.client;
const LEASE = 200;
const RELEASE_IF_MINE = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

async function round(variant, pauseA) {
  const sku = `SKU-${randomUUID()}`;
  await pool.query('INSERT INTO prices (sku, price) VALUES ($1, 0)', [sku]);
  const key = `lock:price-import:${sku}`;
  let holders = 0;
  let overlap = false;
  const writes = [];                                              // order in which writes reached the database

  async function worker(name, price, pause) {
    if (variant === 'advisory') {
      const conn = await pool.connect();
      try {
        await conn.query('SELECT pg_advisory_lock(hashtext($1))', [key]);          // waits; never expires while the session lives
        holders += 1; if (holders > 1) overlap = true;
        await sleep(pause);
        await conn.query('UPDATE prices SET price = $2, writer = $3 WHERE sku = $1', [sku, price, name]);
        writes.push(name);
        holders -= 1;
        await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
      } finally { conn.release(); }
      return;
    }
    const me = randomUUID();
    for (;;) {                                                    // spin until we get the lock
      if (await c.set(key, me, { condition: 'NX', expiration: { type: 'PX', value: LEASE } })) break;
      await sleep(10);
    }
    const token = variant === 'fencing' ? await c.incr(`${key}:fence`) : 0;
    holders += 1; if (holders > 1) overlap = true;
    await sleep(pause);                                           // GC pause / slow work: the lease may expire here
    if (variant === 'fencing') {
      const { rowCount } = await pool.query('UPDATE prices SET price = $2, fence = $3, writer = $4 WHERE sku = $1 AND fence < $3', [sku, price, token, name]);
      if (rowCount === 1) writes.push(name);
    } else {
      await pool.query('UPDATE prices SET price = $2, writer = $3 WHERE sku = $1', [sku, price, name]);
      writes.push(name);
    }
    holders -= 1;
    if (variant === 'naive') await c.del(key);
    else await c.eval(RELEASE_IF_MINE, { keys: [key], arguments: [me] });
  }

  const a = worker('A', 100, pauseA);
  await sleep(5);                                                 // A gets the lock first
  const b = worker('B', 200, 20);
  await Promise.all([a, b]);
  // lost update: B (the newer holder) wrote, and A's older write landed after it
  const lost = writes.indexOf('A') > writes.indexOf('B') && writes.includes('B') && pauseA > LEASE;
  return { overlap, lost };
}

const rows = [];
for (const [variant, label] of [
  ['naive', '1. SET NX PX + DEL'],
  ['owned', '2. + compare-and-delete'],
  ['fencing', '3. + fencing token checked by PostgreSQL'],
  ['advisory', '4. PostgreSQL advisory lock (session)'],
]) {
  let overlaps = 0;
  let lost = 0;
  for (let i = 0; i < 50; i += 1) {
    const r = await round(variant, Math.round(Math.random() * 400));
    overlaps += r.overlap ? 1 : 0;
    lost += r.lost ? 1 : 0;
  }
  rows.push({ variant: label, 'rounds with two holders at once': `${overlaps} / 50`, 'rounds with a lost update': `${lost} / 50` });
}
console.log(`Lease ${LEASE} ms; worker A pauses 0–400 ms after taking the lock; 50 rounds each`);
console.table(rows);

await redis.client.flushDb();
await redis.stop();
await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
