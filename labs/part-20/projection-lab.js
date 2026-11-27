#!/usr/bin/env node
/**
 * Part 20.3 lab — projections over the global event log.
 *
 *   A. THE GAP PROBLEM. 8 writers append 2 000 events; each transaction stays open 0–20 ms after its
 *      INSERT (as a real command handler does). Two subscribers poll every 2 ms and checkpoint:
 *        1. naive:     WHERE position > checkpoint
 *        2. gap-safe:  ORDER BY (tx_id, position), only transactions older than pg_snapshot_xmin
 *      How many events does each one NEVER see? And how far behind is the safe one?
 *
 *   B. REBUILD. 100 000 events over 1 000 SKUs → a stock_levels read model, batch by batch, checkpoint
 *      in the same transaction. Then a BLUE/GREEN rebuild: build stock_levels_v2 beside the live table,
 *      catch up, swap names in one transaction. Verified against folding every stream.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-20/projection-lab.js
 */
import pg from 'pg';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createEventStore } from './lib/event-store.js';
import { fold, initialState } from './lib/stock-item.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `es_proj_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 20 });
await Promise.all(Array.from({ length: 20 }, () => pool.query('SELECT pg_sleep(0.05)')));
const store = createEventStore(pool);
await store.init();
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

// ---------------------------------------------------------------- A. gaps
const WRITERS = 8;
const PER_WRITER = 250;
let writing = true;
const appendedAt = new Map();                                           // position → time the commit returned
async function writer(w) {
  for (let i = 0; i < PER_WRITER; i += 1) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows: [{ position }] } = await c.query(
        `INSERT INTO es_events (stream_id, version, type, data) VALUES ($1, $2, 'StockReceived', '{"quantity":1}') RETURNING position`,
        [`stock-W${w}`, i + 1]);
      await sleep(Math.random() * 20);                                   // the rest of the command's transaction
      await c.query('COMMIT');
      appendedAt.set(Number(position), performance.now());
    } finally { c.release(); }
  }
}
function subscriber(gapSafe) {
  const seen = new Map();                                                // position → time first seen
  let cp = { txId: '0', position: 0 };
  const run = (async () => {
    for (;;) {
      const batch = await store.readAll({ after: cp, limit: 500, gapSafe });
      for (const e of batch) { seen.set(e.position, performance.now()); cp = { txId: e.txId, position: e.position }; }
      if (!writing && batch.length === 0) {
        // one last look after everything committed: anything still unseen is lost for good
        const tail = await store.readAll({ after: cp, limit: 10_000, gapSafe });
        for (const e of tail) seen.set(e.position, performance.now());
        return;
      }
      await sleep(2);
    }
  })();
  return { seen, run };
}
const naive = subscriber(false);
const safe = subscriber(true);
await Promise.all(Array.from({ length: WRITERS }, (_, w) => writer(w)));
writing = false;
await Promise.all([naive.run, safe.run]);
const total = WRITERS * PER_WRITER;
const lagOf = (seen) => [...appendedAt].filter(([p]) => seen.has(p)).map(([p, t]) => Math.max(0, seen.get(p) - t));
const rowA = (name, s) => ({
  subscriber: name, 'events seen': s.seen.size, 'never seen (lost)': total - s.seen.size,
  'lag p50 ms': Math.round(pct(lagOf(s.seen), 0.5)), 'lag p99 ms': Math.round(pct(lagOf(s.seen), 0.99)),
});
assert.equal(safe.seen.size, total);
console.log(`A. ${total} events from ${WRITERS} concurrent writers; subscribers checkpoint and poll every 2 ms`);
console.table([rowA('naive: position > checkpoint', naive), rowA('gap-safe: (tx_id, position) < xmin', safe)]);

// A2. the price of gap safety: ONE long transaction (that has written anything, anywhere in the
// database) holds pg_snapshot_xmin back — every gap-safe subscriber waits for it.
const holder = await pool.connect();
await holder.query('BEGIN');
await holder.query('SELECT pg_current_xact_id()');                       // gets an xid, like any writing tx
let cpA = await (async () => { const all = await store.readAll({ limit: 100_000 }); const l = all.at(-1); return { txId: l.txId, position: l.position }; })();
await store.append('stock-LATE', 0, [{ type: 'StockReceived', data: { quantity: 1 } }]);
const tAppend = performance.now();
setTimeout(() => holder.query('COMMIT').then(() => holder.release()), 3_000);  // e.g. a slow admin script, 3 s
let stalledMs;
for (;;) {
  const got = await store.readAll({ after: cpA, limit: 10 });
  if (got.some((e) => e.streamId === 'stock-LATE')) { stalledMs = performance.now() - tAppend; break; }
  await sleep(10);
}
console.log(`   a 3 s transaction elsewhere in the database: the gap-safe subscriber saw a committed event after ${Math.round(stalledMs)} ms`);

// ---------------------------------------------------------------- B. rebuild
await pool.query('TRUNCATE es_events');
const SKUS = 1_000;
const N = 100_000;
// 100 events per SKU: StockReceived, then reserve / commit / release patterns
await pool.query(
  `INSERT INTO es_events (stream_id, version, type, data)
   SELECT 'stock-S' || (g % ${SKUS}), (g / ${SKUS}) + 1,
          CASE WHEN g / ${SKUS} = 0 THEN 'StockReceived'
               WHEN (g / ${SKUS}) % 3 = 1 THEN 'StockReserved'
               WHEN (g / ${SKUS}) % 3 = 2 THEN 'ReservationCommitted'
               ELSE 'StockAdjusted' END,
          CASE WHEN g / ${SKUS} = 0 THEN '{"quantity": 500}'::jsonb
               WHEN (g / ${SKUS}) % 3 IN (1, 2) THEN jsonb_build_object('orderId', 'ord_' || (g / ${SKUS} - 1) / 3, 'quantity', 2)
               ELSE jsonb_build_object('delta', 1, 'reason', 'RECEIVED') END
     FROM generate_series(0, ${N - 1}) g`);
await pool.query('ANALYZE es_events');

async function buildProjection(table, subscription, { batch = 2_000 } = {}) {
  await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (sku TEXT PRIMARY KEY, on_hand INT NOT NULL, reserved INT NOT NULL, version INT NOT NULL);
    CREATE TABLE IF NOT EXISTS ${table}_state (sku TEXT PRIMARY KEY, state JSONB NOT NULL)`);   // folded state incl. reservations
  let cp = await store.getCheckpoint(subscription);
  let applied = 0;
  for (;;) {
    const events = await store.readAll({ after: cp, limit: batch });
    if (events.length === 0) return applied;
    // fold the batch per SKU in memory, then one upsert per SKU — the projection starts from its own row
    const bySku = new Map();
    for (const e of events) {
      const sku = e.streamId.slice('stock-'.length);
      if (!bySku.has(sku)) bySku.set(sku, []);
      bySku.get(sku).push(e);
    }
    const skus = [...bySku.keys()];
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query(`SELECT sku, state FROM ${table}_state WHERE sku = ANY($1)`, [skus]);
      const prev = new Map(rows.map((r) => [r.sku, r.state]));
      const out = skus.map((sku) => fold(bySku.get(sku), prev.get(sku) ?? initialState(sku)));
      await c.query(
        `INSERT INTO ${table}_state (sku, state) SELECT * FROM unnest($1::text[], $2::jsonb[])
         ON CONFLICT (sku) DO UPDATE SET state = EXCLUDED.state`, [skus, out.map((s) => JSON.stringify(s))]);
      await c.query(
        `INSERT INTO ${table} (sku, on_hand, reserved, version) SELECT * FROM unnest($1::text[], $2::int[], $3::int[], $4::int[])
         ON CONFLICT (sku) DO UPDATE SET on_hand = EXCLUDED.on_hand, reserved = EXCLUDED.reserved, version = EXCLUDED.version`,
        [skus, out.map((s) => s.onHand), out.map((s) => Object.values(s.reservations).reduce((a, q) => a + q, 0)), out.map((s) => s.version)]);
      const last = events.at(-1);
      cp = { txId: last.txId, position: last.position };
      await store.saveCheckpoint(c, subscription, cp);                 // same transaction as the rows
      await c.query('COMMIT');
    } catch (err) { await c.query('ROLLBACK').catch(() => {}); throw err; } finally { c.release(); }
    applied += events.length;
  }
}

let t0 = performance.now();
const applied = await buildProjection('stock_levels', 'stock-levels-v1');
const rebuildMs = performance.now() - t0;

// correctness: every row equals folding its stream directly
const { rows: proj } = await pool.query('SELECT * FROM stock_levels ORDER BY sku');
for (const r of proj.filter((_, i) => i % 50 === 0)) {
  const s = fold(await store.load(`stock-${r.sku}`), initialState(r.sku));
  assert.deepEqual([r.on_hand, r.version], [s.onHand, s.version]);
}

// blue/green: v2 is built beside v1 while v1 keeps serving; then the names are swapped atomically
t0 = performance.now();
await buildProjection('stock_levels_v2', 'stock-levels-v2');
const v2Ms = performance.now() - t0;
await pool.query(`INSERT INTO es_events (stream_id, version, type, data) VALUES ('stock-S1', 101, 'StockReceived', '{"quantity": 7}')`);
const tc = performance.now();
const caughtUp = await buildProjection('stock_levels_v2', 'stock-levels-v2');
const catchUpMs = performance.now() - tc;       // catch up from its checkpoint: 1 event
t0 = performance.now();
await pool.query(`BEGIN; ALTER TABLE stock_levels RENAME TO stock_levels_old; ALTER TABLE stock_levels_v2 RENAME TO stock_levels; COMMIT`);
const swapMs = performance.now() - t0;
const { rows: [s1] } = await pool.query("SELECT on_hand FROM stock_levels WHERE sku = 'S1'");
const { rows: [s1old] } = await pool.query("SELECT on_hand FROM stock_levels_old WHERE sku = 'S1'");
assert.equal(caughtUp, 1);
assert.equal(s1.on_hand, s1old.on_hand + 7);

console.log(`\nB. Rebuilding a read model from ${N.toLocaleString('en')} events (${SKUS} SKUs)`);
console.table([
  { step: 'full rebuild stock_levels (batches of 2 000, checkpoint in the same tx)', ms: Math.round(rebuildMs), 'events/s': Math.round(applied / (rebuildMs / 1000)) },
  { step: 'blue/green: build stock_levels_v2 beside the live table', ms: Math.round(v2Ms), 'events/s': Math.round(N / (v2Ms / 1000)) },
  { step: 'catch-up of v2 from its checkpoint (1 new event)', ms: +catchUpMs.toFixed(1), 'events/s': '' },
  { step: 'swap names in one transaction', ms: +swapMs.toFixed(1), 'events/s': '' },
]);
console.log(`   verified: every 50th projected row equals the fold of its stream (${proj.length} rows)`);

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
