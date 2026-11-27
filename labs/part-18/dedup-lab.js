#!/usr/bin/env node
/**
 * Part 18.5 lab — deduplication under REAL concurrency, on PostgreSQL.
 *
 *   A. The SAME message delivered 50 times at once (redelivery storm). Three consumers:
 *        1. "have I seen it?" SELECT, then INSERT (check-then-act, no constraint)
 *        2. INSERT … ON CONFLICT DO NOTHING on a PRIMARY KEY (ShopFlow's inbox)
 *        3. pg_advisory_xact_lock(message id), then check-then-act
 *
 *   B. 20 DIFFERENT messages that mean the same thing ("charge order ord_1", e.g. re-sent by a
 *      saga after a timeout). An inbox keyed on message id lets all 20 through; a UNIQUE
 *      constraint on the BUSINESS key (payments.order_id) lets one.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-18/dedup-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `dedup_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 25 });
await pool.query(`
  CREATE TABLE seen_plain (message_id TEXT);                                   -- no constraint
  CREATE TABLE inbox (consumer TEXT, message_id TEXT, PRIMARY KEY (consumer, message_id));
  CREATE TABLE effects (message_id TEXT, order_id TEXT);
  CREATE TABLE payments_no_key (order_id TEXT, message_id TEXT);
  CREATE TABLE payments (order_id TEXT PRIMARY KEY, message_id TEXT);`);

// warm the pool: 25 open connections, so the deliveries really run at the same time
await Promise.all(Array.from({ length: 25 }, () => pool.query('SELECT pg_sleep(0.05)')));

async function tx(work) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await work(c); await c.query('COMMIT'); return r; } catch (err) { await c.query('ROLLBACK'); throw err; } finally { c.release(); }
}
const work = () => sleep(Math.random() * 5);              // the handler's own time between check and write

const consumers = {
  '1 SELECT, then INSERT (no constraint)': (id) => tx(async (c) => {
    const { rowCount } = await c.query('SELECT 1 FROM seen_plain WHERE message_id = $1', [id]);
    if (rowCount) return;
    await work();
    await c.query('INSERT INTO seen_plain VALUES ($1)', [id]);
    await c.query("INSERT INTO effects VALUES ($1, 'ord_1')", [id]);
  }),
  '2 INSERT … ON CONFLICT DO NOTHING (inbox PK)': (id) => tx(async (c) => {
    const { rowCount } = await c.query("INSERT INTO inbox VALUES ('lab', $1) ON CONFLICT DO NOTHING", [id]);
    if (!rowCount) return;
    await work();
    await c.query("INSERT INTO effects VALUES ($1, 'ord_1')", [id]);
  }),
  '3 advisory lock, then SELECT/INSERT': (id) => tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [id]);
    const { rowCount } = await c.query('SELECT 1 FROM seen_plain WHERE message_id = $1', [id]);
    if (rowCount) return;
    await work();
    await c.query('INSERT INTO seen_plain VALUES ($1)', [id]);
    await c.query("INSERT INTO effects VALUES ($1, 'ord_1')", [id]);
  }),
};

const rowsA = [];
for (const [name, consume] of Object.entries(consumers)) {
  await pool.query('TRUNCATE seen_plain, inbox, effects');
  const id = randomUUID();
  const t = performance.now();
  await Promise.all(Array.from({ length: 50 }, () => consume(id)));
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM effects');
  rowsA.push({ consumer: name, deliveries: 50, effects: n, ms: Math.round(performance.now() - t) });
}
console.log('\nA. One message, 50 concurrent deliveries — how many effects?');
console.table(rowsA);

// ---------------------------------------------------------------- B. same intent, different ids
const rowsB = [];
for (const [name, table] of [['inbox on message id only', 'payments_no_key'], ['+ UNIQUE (order_id): the business key', 'payments']]) {
  await pool.query('TRUNCATE inbox, payments_no_key, payments');
  await Promise.all(Array.from({ length: 20 }, () => tx(async (c) => {
    const id = randomUUID();                                // a NEW message every time
    const { rowCount } = await c.query("INSERT INTO inbox VALUES ('payment', $1) ON CONFLICT DO NOTHING", [id]);
    if (!rowCount) return;
    await work();
    await c.query(`INSERT INTO ${table} VALUES ('ord_1', $1) ON CONFLICT DO NOTHING`, [id]);
  })));
  const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
  rowsB.push({ dedup: name, 'messages ("charge ord_1")': 20, 'payments for ord_1': n });
}
console.log('\nB. 20 different messages, same intent — how many payments for one order?');
console.table(rowsB);

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
