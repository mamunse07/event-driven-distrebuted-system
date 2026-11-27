#!/usr/bin/env node
/**
 * Part 17.5 lab — two ways an outbox publisher can REORDER the events of one order.
 *
 *   A. ORDER BY created_at: created_at = now() = the transaction's START time. A transaction that
 *      started first but had to wait for the order's row lock commits second — with the EARLIER
 *      timestamp. Same scenario, ORDER BY seq (BIGSERIAL, taken at INSERT time).
 *
 *   B. Several publisher replicas, each grabbing batches with SKIP LOCKED and no leader:
 *      replica 1 takes rows 1–10, replica 2 takes 11–20 and may send them first. Then the same
 *      load with ONE leader (ShopFlow's createOutboxPublisher, one advisory lock per service).
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-17/outbox-ordering-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOutboxPublisher, OUTBOX_PUBLISHER_DDL } from '@shopflow/messaging';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `outbox_order_lab_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 20 });
await pool.query(`
  CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL);
  CREATE TABLE outbox (
    id UUID PRIMARY KEY, kind TEXT NOT NULL, destination TEXT NOT NULL, routing_key TEXT NOT NULL,
    message_type TEXT NOT NULL, envelope JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ);`);
await pool.query(OUTBOX_PUBLISHER_DDL);
const add = (c, key, type, n) => c.query(
  "INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope) VALUES ($1, 'event', 't', $2, $3, $4)",
  [randomUUID(), key, type, { key, n }]);

// ---------------------------------------------------------------- A. created_at vs seq
await pool.query("INSERT INTO orders VALUES ('ord_1', 'AWAITING_PAYMENT')");
const t2 = await pool.connect();
const t1 = await pool.connect();
await t2.query('BEGIN');                                   // T2 STARTS first (e.g. payment reply: inbox insert, …)
await t2.query('SELECT 1');                                // now() is fixed here
await sleep(50);
await t1.query('BEGIN');                                   // T1 starts later…
await t1.query("SELECT * FROM orders WHERE id = 'ord_1' FOR UPDATE");      // …but gets the lock first
await add(t1, 'ord_1', 'OrderConfirmed', 1);
const t2Waits = t2.query("SELECT * FROM orders WHERE id = 'ord_1' FOR UPDATE"); // T2 waits for T1
await sleep(50);
await t1.query("UPDATE orders SET status = 'CONFIRMED' WHERE id = 'ord_1'");
await t1.query('COMMIT');
await t2Waits;                                             // T2 now sees CONFIRMED and writes the NEXT fact
await add(t2, 'ord_1', 'OrderShipped', 2);
await t2.query('COMMIT');
t1.release(); t2.release();
const byCreated = (await pool.query('SELECT message_type FROM outbox ORDER BY created_at, id')).rows.map((r) => r.message_type);
const bySeq = (await pool.query('SELECT message_type FROM outbox ORDER BY seq')).rows.map((r) => r.message_type);
console.log('\nA. Same order, two transactions; T2 started first but committed second (it waited for T1\'s lock)');
console.log(`   ORDER BY created_at → ${byCreated.join(' → ')}   ${byCreated[0] === 'OrderConfirmed' ? '✔' : '✘ shipped before confirmed'}`);
console.log(`   ORDER BY seq        → ${bySeq.join(' → ')}   ${bySeq[0] === 'OrderConfirmed' ? '✔' : '✘'}`);

// ---------------------------------------------------------------- B. many replicas vs one leader
const KEYS = 20;
const PER_KEY = 50;
async function load() {
  await pool.query('TRUNCATE outbox');
  const c = await pool.connect();
  await c.query('BEGIN');
  for (let n = 1; n <= PER_KEY; n += 1) for (let k = 0; k < KEYS; k += 1) await add(c, `ord_${k}`, 'Step', n);
  await c.query('COMMIT');
  c.release();
}
function sink() {
  const seen = [];                                         // arrival order at the "broker"
  const transport = async (rows) => {
    await sleep(Math.random() * 15);                       // network jitter per batch
    for (const r of rows) seen.push(r.envelope);
  };
  return { seen, transport };
}
const inversions = (seen) => {
  const last = new Map();
  let bad = 0;
  for (const { key, n } of seen) { if ((last.get(key) ?? 0) > n) bad += 1; last.set(key, Math.max(last.get(key) ?? 0, n)); }
  return bad;
};
async function drain(publishers) {
  for (const p of publishers) await p.start();
  while ((await pool.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL')).rows[0].n > 0) await sleep(20);
  for (const p of publishers) await p.stop();
}

const rows = [];
for (const [label, sameLeader] of [['3 replicas, SKIP LOCKED, no leader', false], ['3 replicas, one leader (advisory lock)', true]]) {
  await load();
  const s = sink();
  // different service names = three independent locks = three active publishers
  const publishers = [0, 1, 2].map((i) => createOutboxPublisher({
    pool, service: sameLeader ? 'lab' : `lab-${i}`, transports: { event: s.transport }, logger: quiet,
    batchSize: 10, pollIntervalMs: 20, leaderRetryMs: 20, listen: false,
  }));
  await drain(publishers);
  rows.push({ publishers: label, delivered: s.seen.length, 'out-of-order arrivals (per order)': inversions(s.seen) });
}
console.log(`\nB. ${KEYS} orders × ${PER_KEY} events each, batches of 10, 0–15 ms jitter per send`);
console.table(rows);

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
