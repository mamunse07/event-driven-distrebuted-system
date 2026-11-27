#!/usr/bin/env node
/**
 * Part 28.2 lab — the LOCK QUEUE: a "harmless" ALTER TABLE stops checkout.
 *
 * `ALTER TABLE orders ADD COLUMN …` (nullable, no default) changes only the catalog: milliseconds. But it needs
 * an ACCESS EXCLUSIVE lock. If any transaction holds even ACCESS SHARE on orders (a SELECT inside a long
 * transaction: a report, a stuck request), the ALTER waits — and every query that arrives AFTER it queues behind
 * the ALTER, not behind the report. 16 clients read orders by id the whole time; a 4 s report starts at 1 s;
 * the migration starts at 1.5 s.
 *   1. migration without lock_timeout
 *   2. migration with lock_timeout = 200 ms, retried every 500 ms (what @shopflow/postgres createMigrator does)
 * Measured: reads slower than 100 ms, the longest read, and how long the migration took.
 *   node labs/part-28/ddl-lock-lab.js
 */
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `ddl_lock_lab_${process.pid}`;
const url = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const setup = new pg.Client({ connectionString: url });
await setup.connect();
await setup.query("CREATE TABLE orders (id INT PRIMARY KEY, status TEXT NOT NULL, total_minor BIGINT NOT NULL)");
await setup.query("INSERT INTO orders SELECT g, 'CONFIRMED', 1999 FROM generate_series(1, 100000) g");
await setup.end();

async function scenario(label, lockTimeoutMs, col) {
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  pool.on('error', () => {});
  let running = true;
  const lat = [];
  const t0 = performance.now();
  const readers = Array.from({ length: 16 }, async () => {
    while (running) {
      const s = performance.now();
      await pool.query('SELECT * FROM orders WHERE id = $1', [1 + Math.floor(Math.random() * 100000)]);
      lat.push(performance.now() - s);
      await sleep(5);
    }
  });
  await sleep(1_000);
  const report = (async () => {
    const c = await pool.connect();
    await c.query('BEGIN');
    await c.query('SELECT count(*) FROM orders');                    // ACCESS SHARE, held until COMMIT
    await sleep(4_000);                                               // … the report keeps working
    await c.query('COMMIT');
    c.release();
  })();
  await sleep(500);
  const m0 = performance.now();
  let attempts = 0;
  const mig = new pg.Client({ connectionString: url });
  await mig.connect();
  if (lockTimeoutMs) await mig.query(`SET lock_timeout = ${lockTimeoutMs}`);
  for (;;) {
    attempts += 1;
    try { await mig.query(`ALTER TABLE orders ADD COLUMN ${col} TEXT`); break; } catch (err) {
      if (err.code !== '55P03') throw err;
      await sleep(500);
    }
  }
  const migMs = performance.now() - m0;
  await mig.end();
  await report;
  await sleep(500);
  running = false;
  await Promise.all(readers);
  await pool.end();
  return {
    migration: label, reads: lat.length, 'reads > 100 ms': lat.filter((x) => x > 100).length,
    'longest read ms': Math.round(Math.max(...lat)), 'migration took ms': Math.round(migMs), 'ALTER attempts': attempts,
    'total s': +((performance.now() - t0) / 1000).toFixed(1),
  };
}

const rows = [
  await scenario('1. ALTER TABLE, no lock_timeout', 0, 'note_a'),
  await scenario('2. lock_timeout 200 ms + retry', 200, 'note_b'),
];
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
console.log('16 readers on orders; a 4 s report transaction from t=1 s; ALTER TABLE orders ADD COLUMN at t=1.5 s');
console.table(rows);
