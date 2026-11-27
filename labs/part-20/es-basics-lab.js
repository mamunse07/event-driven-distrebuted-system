#!/usr/bin/env node
/**
 * Part 20.1, 20.2, 20.4 lab — an event-sourced stock item on PostgreSQL.
 *
 *   A. Optimistic concurrency: 30 checkouts reserve 1 unit each of a SKU with 10 in stock, at once.
 *        1. load → decide → append(expected version), on conflict reload and DECIDE again
 *        2. the classic mistake: on conflict retry only the APPEND (at the new version), not the decision
 *   B. Rebuilding state: load + fold time for streams of 10 … 10 000 events
 *   C. Temporal query: the state as of any version, for free
 *   D. Snapshots: the 10 000-event stream with no snapshot, a snapshot 50 events behind, and a snapshot
 *      whose schema version is stale (must be ignored → full replay)
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-20/es-basics-lab.js
 */
import pg from 'pg';
import assert from 'node:assert/strict';
import { createEventStore } from './lib/event-store.js';
import { createStockCommandHandler, decide, fold, initialState } from './lib/stock-item.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `es_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 30 });
await Promise.all(Array.from({ length: 30 }, () => pool.query('SELECT pg_sleep(0.05)')));   // warm: real concurrency
const store = createEventStore(pool);
await store.init();
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const r2 = (x) => +x.toFixed(2);
async function timed(n, fn) { const t = []; for (let i = 0; i < n; i += 1) { const s = performance.now(); await fn(i); t.push(performance.now() - s); } return t; }

// ---------------------------------------------------------------- A. concurrency
const handler = createStockCommandHandler(store, { maxAttempts: 50 });
async function race(sku, reserveOne) {
  await handler.handle(sku, { type: 'Receive', quantity: 10 });
  const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => reserveOne(sku, `ord_${i}`)));
  const state = await handler.loadState(sku);
  return {
    accepted: results.filter((r) => r.status === 'fulfilled').length,
    rejected: results.filter((r) => r.status === 'rejected' && r.reason.code === 'INSUFFICIENT_STOCK').length,
    conflicts: results.filter((r) => r.status === 'fulfilled').reduce((a, r) => a + r.value.attempts - 1, 0),
    reservedInState: Object.values(state.reservations).reduce((a, q) => a + q, 0),
    onHand: state.onHand,
  };
}
const right = await race('MUG-A', (sku, orderId) => handler.handle(sku, { type: 'Reserve', orderId, quantity: 1 }));

// the mistake: decide once, then on conflict just re-append the SAME events at the newest version
async function retryAppendOnly(sku, orderId) {
  const state = await handler.loadState(sku);
  const events = decide(state, { type: 'Reserve', orderId, quantity: 1 });   // decided on THIS state …
  for (let attempt = 1; ; attempt += 1) {
    const { rows: [{ v }] } = await pool.query('SELECT coalesce(max(version), 0) AS v FROM es_events WHERE stream_id = $1', [`stock-${sku}`]);
    try { await store.append(`stock-${sku}`, v, events); return { attempts: attempt }; } // … appended on ANOTHER
    catch (err) { if (err.name !== 'ConcurrencyError' || attempt > 50) throw err; }
  }
}
const wrong = await race('MUG-B', retryAppendOnly);
assert.equal(right.accepted, 10);
assert.equal(right.reservedInState, 10);

console.log('A. 30 concurrent "reserve 1" against 10 in stock');
console.table([
  { strategy: 'reload + decide again on conflict', ...right },
  { strategy: 'retry the append only (mistake)', ...wrong },
]);

// ---------------------------------------------------------------- B. rebuild cost
// bulk-load streams: one StockReceived, then reserve/release pairs (the state stays small, the stream grows)
async function bulkStream(streamId, n) {
  await pool.query(
    `INSERT INTO es_events (stream_id, version, type, data)
     SELECT $1, 1, 'StockReceived', '{"quantity": 1000}'::jsonb
     UNION ALL
     SELECT $1, g, CASE WHEN g % 2 = 0 THEN 'StockReserved' ELSE 'ReservationReleased' END,
            jsonb_build_object('orderId', 'ord_' || (g / 2), 'quantity', 1)
       FROM generate_series(2, $2::int) g`, [streamId, n]);
}
const sizes = [10, 100, 1_000, 10_000];
const rebuild = [];
for (const n of sizes) {
  await bulkStream(`stock-BIG-${n}`, n);
  const runs = await timed(20, async () => fold(await store.load(`stock-BIG-${n}`), initialState(`BIG-${n}`)));
  const s = fold(await store.load(`stock-BIG-${n}`), initialState(`BIG-${n}`));
  assert.equal(s.version, n);
  rebuild.push({ 'events in stream': n, 'load + fold p50 ms': r2(pct(runs, 0.5)), 'p99 ms': r2(pct(runs, 0.99)) });
}
console.log('\nB. Rebuilding state from the stream (every command does this)');
console.table(rebuild);

// ---------------------------------------------------------------- C. temporal query
const history = await store.load('stock-MUG-A');
const asOf = (v) => fold(history.filter((e) => e.version <= v), initialState('MUG-A'));
console.log('\nC. Temporal query — MUG-A as of version …');
console.table([1, 5, 11].map((v) => {
  const s = asOf(v);
  return { version: v, onHand: s.onHand, reserved: Object.keys(s.reservations).length, 'last event': history[v - 1].type };
}));

// ---------------------------------------------------------------- D. snapshots
const big = 'stock-BIG-10000';
const SNAP = 1;
const full = fold(await store.load(big), initialState('BIG-10000'));
const at = full.version - 50;                                              // a snapshot 50 events behind the head
await store.saveSnapshot(big, at, SNAP, fold(await store.load(big, { toVersion: at }), initialState('BIG-10000')));
const withSnap = createStockCommandHandler(store, { snapshotEvery: 100, snapshotSchema: SNAP });
const staleSchema = createStockCommandHandler(store, { snapshotEvery: 100, snapshotSchema: SNAP + 1 });
const noSnap = createStockCommandHandler(store);
assert.deepEqual(await withSnap.loadState('BIG-10000'), full);            // same state, either way
const d = [
  ['no snapshot (10 000 events)', noSnap],
  ['snapshot + 50 events', withSnap],
  ['snapshot with a stale schema → ignored', staleSchema],
];
const snapRows = [];
for (const [label, h] of d) {
  const runs = await timed(30, () => h.loadState('BIG-10000'));
  snapRows.push({ load: label, 'p50 ms': r2(pct(runs, 0.5)), 'p99 ms': r2(pct(runs, 0.99)) });
}
const { rows: [{ bytes }] } = await pool.query("SELECT pg_column_size(state) AS bytes FROM es_snapshots WHERE stream_id = $1", [big]);
console.log('\nD. Snapshots — loading the 10 000-event stream');
console.table(snapRows);
console.log(`   snapshot size ${bytes} bytes; reservations open in state: ${Object.keys(full.reservations).length}`);

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
