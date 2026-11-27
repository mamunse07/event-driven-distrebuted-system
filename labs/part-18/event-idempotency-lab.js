#!/usr/bin/env node
/**
 * Part 18.6 lab — four consumers of the same event stream, on PostgreSQL.
 *
 * Stream: 500 orders, each with OrderCreated(total) and later OrderConfirmed. Then the realities:
 *   - 15 % of events are delivered TWICE with the same eventId (redelivery, outbox crash)
 *   - 5 % are published AGAIN with a NEW eventId (a producer retry that rebuilt the message)
 *   - the whole topic is REPLAYED once (projection rebuild, Part 12)
 *
 * Consumers:
 *   1. naive:      UPDATE stats SET revenue = revenue + total            (an increment per event)
 *   2. inbox:      the same increment, guarded by processed_messages     (dedup by eventId)
 *   3. natural:    UPSERT the fact keyed by orderId, revenue = SUM(view)  (idempotent by design)
 *   4. inbox + natural
 *
 *   ADMIN_DATABASE_URL=… node labs/part-18/event-idempotency-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `event_idem_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 5 });

// ---------------------------------------------------------------- the stream
let seed = 42;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };   // deterministic
const base = [];
for (let i = 0; i < 500; i += 1) {
  const orderId = `ord_${i}`;
  base.push({ eventId: randomUUID(), type: 'OrderCreated', orderId, total: 1000 + Math.floor(rnd() * 9000) });
}
for (let i = 0; i < 500; i += 1) base.push({ eventId: randomUUID(), type: 'OrderConfirmed', orderId: `ord_${i}` });
const stream = [];
for (const e of base) {
  stream.push(e);
  if (rnd() < 0.15) stream.push({ ...e });                              // same eventId
  if (rnd() < 0.05) stream.push({ ...e, eventId: randomUUID() });       // same fact, NEW eventId
}
stream.push(...base);                                                   // full replay
const truth = base.filter((e) => e.type === 'OrderCreated').reduce((s, e) => s + e.total, 0);

// ---------------------------------------------------------------- consumers
async function tx(work) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await work(c); await c.query('COMMIT'); return r; } catch (err) { await c.query('ROLLBACK'); throw err; } finally { c.release(); }
}
const once = (c, name, e) => c.query('INSERT INTO processed_messages VALUES ($1, $2) ON CONFLICT DO NOTHING', [name, e.eventId]).then((r) => r.rowCount === 1);
const increment = (c, name, e) => (e.type === 'OrderCreated' ? c.query('UPDATE stats SET revenue = revenue + $2 WHERE consumer = $1', [name, e.total]) : null);
const upsert = (c, name, e) => (e.type === 'OrderCreated'
  ? c.query(`INSERT INTO order_facts VALUES ($1, $2, $3, false) ON CONFLICT (consumer, order_id) DO UPDATE SET total = EXCLUDED.total`, [name, e.orderId, e.total])
  : c.query(`INSERT INTO order_facts VALUES ($1, $2, NULL, true) ON CONFLICT (consumer, order_id) DO UPDATE SET confirmed = true`, [name, e.orderId]));

const consumers = {
  '1 naive increment': (c, e) => increment(c, '1', e),
  '2 inbox + increment': async (c, e) => { if (await once(c, '2', e)) await increment(c, '2', e); },
  '3 natural (upsert facts, SUM)': (c, e) => upsert(c, '3', e),
  '4 inbox + natural': async (c, e) => { if (await once(c, '4', e)) await upsert(c, '4', e); },
};
await pool.query(`
  CREATE TABLE processed_messages (consumer TEXT, message_id TEXT, PRIMARY KEY (consumer, message_id));
  CREATE TABLE stats (consumer TEXT PRIMARY KEY, revenue BIGINT NOT NULL DEFAULT 0);
  CREATE TABLE order_facts (consumer TEXT, order_id TEXT, total BIGINT, confirmed BOOLEAN, PRIMARY KEY (consumer, order_id));
  INSERT INTO stats (consumer) VALUES ('1'), ('2');`);

const rows = [];
for (const [name, consume] of Object.entries(consumers)) {
  const id = name[0];
  const t = performance.now();
  for (const e of stream) await tx((c) => consume(c, e));
  const ms = performance.now() - t;
  const revenue = Number((id === '1' || id === '2')
    ? (await pool.query('SELECT revenue FROM stats WHERE consumer = $1', [id])).rows[0].revenue
    : (await pool.query('SELECT COALESCE(SUM(total), 0) AS s FROM order_facts WHERE consumer = $1', [id])).rows[0].s);
  const inboxRows = (await pool.query('SELECT count(*)::int AS n FROM processed_messages WHERE consumer = $1', [id])).rows[0].n;
  rows.push({ consumer: name, revenue, 'error vs truth': revenue === truth ? '0' : `+${(((revenue - truth) / truth) * 100).toFixed(1)} %`, 'inbox rows': inboxRows, 'µs/event': Math.round((ms * 1000) / stream.length) });
}
console.log(`\n${stream.length} deliveries of ${base.length} events (15 % same-id duplicates, 5 % new-id duplicates, one full replay). True revenue ${truth}`);
console.table(rows);

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
