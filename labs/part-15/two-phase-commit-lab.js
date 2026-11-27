#!/usr/bin/env node
/**
 * Part 15.4 lab — Two-Phase Commit across order_db and inventory_db with PostgreSQL's own
 * PREPARE TRANSACTION / COMMIT PREPARED. The coordinator is this Node process.
 *
 *   A. it works: atomic commit, and a NO vote rolls back both
 *   B. the price: latency per checkout and throughput on one hot SKU, 2PC vs two local commits
 *   C. the blocking problem: the coordinator is SIGKILLed between PREPARE and COMMIT
 *      → in-doubt transactions hold row locks that no session owns; nobody can decide but the
 *        coordinator's log. Two cases: no decision logged yet / COMMIT decision logged.
 *
 * Needs max_prepared_transactions > 0 (PostgreSQL's default is 0 — 2PC is OFF by default):
 *   ALTER SYSTEM SET max_prepared_transactions = 64;  -- then restart PostgreSQL
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-15/two-phase-commit-lab.js
 */
import pg from 'pg';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const urlFor = (name) => ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);

/** Coordinator: one checkout as a distributed transaction. `decide` lets the lab crash in between. */
async function twoPhaseCheckout({ order, inventory, coord, names }, orderId, { sku = 'MUG-BLUE', beforeDecision, afterDecision } = {}) {
  const gid = `checkout:${orderId}`;                         // the coordinator's transaction id
  // participant ids: PostgreSQL gids are unique per CLUSTER, so each branch needs its own
  const branch = { order: `${names.order}:${gid}`, inventory: `${names.inventory}:${gid}` };
  const o = await order.connect();
  const i = await inventory.connect();
  try {
    // ---- phase 1: do the work, then ask every participant to PREPARE (vote)
    await o.query('BEGIN');
    await o.query("INSERT INTO orders VALUES ($1, 'CONFIRMED')", [orderId]);
    await i.query('BEGIN');
    const { rowCount } = await i.query('UPDATE stock SET on_hand = on_hand - 1 WHERE sku = $1 AND on_hand >= 1', [sku]);
    if (rowCount === 0) {                                     // inventory votes NO
      await i.query('ROLLBACK');
      await o.query('ROLLBACK');
      return 'aborted: inventory voted NO';
    }
    await o.query(`PREPARE TRANSACTION '${branch.order}'`);           // vote YES: durable, locks kept, session freed
    await i.query(`PREPARE TRANSACTION '${branch.inventory}'`);
    await beforeDecision?.();
    // ---- the decision is the coordinator's, and it must be durable BEFORE phase 2
    await coord.query("INSERT INTO decisions VALUES ($1, 'COMMIT')", [gid]);
    await afterDecision?.();
    // ---- phase 2
    await o.query(`COMMIT PREPARED '${branch.order}'`);
    await i.query(`COMMIT PREPARED '${branch.inventory}'`);
    return 'committed';
  } finally {
    o.release();
    i.release();
  }
}

async function localCheckout({ order, inventory }, orderId, sku = 'MUG-BLUE') {
  const i = await inventory.connect();
  try {
    await i.query('BEGIN');
    const { rowCount } = await i.query('UPDATE stock SET on_hand = on_hand - 1 WHERE sku = $1 AND on_hand >= 1', [sku]);
    await i.query(rowCount ? 'COMMIT' : 'ROLLBACK');
    if (!rowCount) return 'aborted';
  } finally { i.release(); }
  await order.query("INSERT INTO orders VALUES ($1, 'CONFIRMED')", [orderId]);
  return 'committed';
}

// ============================================================ child: a coordinator that will be killed
if (process.argv[2] === '--coordinator') {
  const [, , , names, orderId, crashPoint] = process.argv;
  const parsed = JSON.parse(names);
  const { order, inventory, coord } = parsed;
  const pools = { names: parsed, order: new pg.Pool({ connectionString: urlFor(order) }), inventory: new pg.Pool({ connectionString: urlFor(inventory) }), coord: new pg.Pool({ connectionString: urlFor(coord) }) };
  const hang = () => { console.log('PREPARED'); return new Promise(() => {}); };   // parent SIGKILLs us here
  await twoPhaseCheckout(pools, orderId, crashPoint === 'before-decision' ? { beforeDecision: hang } : { afterDecision: hang });
  process.exit(0);
}

// ============================================================ parent
const NAMES = { order: `tpc_order_${process.pid}`, inventory: `tpc_inventory_${process.pid}`, coord: `tpc_coord_${process.pid}` };
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
const { rows: [{ max_prepared_transactions: maxPrepared }] } = await admin.query('SHOW max_prepared_transactions');
if (Number(maxPrepared) === 0) {
  console.error('max_prepared_transactions = 0 → 2PC is disabled. See the header of this file.');
  process.exit(1);
}
for (const name of Object.values(NAMES)) await admin.query(`CREATE DATABASE ${name}`);
const db = Object.fromEntries(Object.entries(NAMES).map(([k, name]) => [k, new pg.Pool({ connectionString: urlFor(name), max: 20 })]));
db.names = NAMES;
await db.order.query('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
await db.inventory.query('CREATE TABLE stock (sku TEXT PRIMARY KEY, on_hand INT NOT NULL)');
await db.coord.query('CREATE TABLE decisions (gid TEXT PRIMARY KEY, decision TEXT NOT NULL)');
const resetStock = async (onHand) => {
  await db.inventory.query('TRUNCATE stock');
  await db.inventory.query("INSERT INTO stock VALUES ('MUG-BLUE', $1), ('LAST-ONE', 0)", [onHand]);
};
await resetStock(1_000_000);
const exists = async (id) => (await db.order.query('SELECT 1 FROM orders WHERE id = $1', [id])).rowCount === 1;

// ---- A. correctness
console.log('\nA. Atomic commit across two databases');
console.log(`   happy path:          ${await twoPhaseCheckout(db, 'ord_a1')}; order row exists: ${await exists('ord_a1')}`);
console.log(`   sold-out SKU:        ${await twoPhaseCheckout(db, 'ord_a2', { sku: 'LAST-ONE' })}; order row exists: ${await exists('ord_a2')}`);

// ---- B. price
const percentile = (xs, p) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)];
async function timeSequential(fn, n) {
  const ms = [];
  for (let k = 0; k < n; k += 1) { const t = performance.now(); await fn(k); ms.push(performance.now() - t); }
  return ms;
}
async function hotSkuThroughput(fn, total, concurrency) {
  let next = 0;
  const t = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => { while (next < total) await fn(next++); }));
  return Math.round(total / ((performance.now() - t) / 1000));
}
const N = 300;
const local = await timeSequential((k) => localCheckout(db, `ord_l_${k}`), N);
const tpc = await timeSequential((k) => twoPhaseCheckout(db, `ord_t_${k}`), N);
const localTp = await hotSkuThroughput((k) => localCheckout(db, `ord_lh_${k}`), 400, 10);
const tpcTp = await hotSkuThroughput((k) => twoPhaseCheckout(db, `ord_th_${k}`), 400, 10);
console.log(`\nB. Price — ${N} sequential checkouts, then 400 checkouts of ONE sku with 10 in parallel`);
console.table({
  'two local commits (not atomic)': { 'round trips': 4, 'avg ms': +(local.reduce((a, b) => a + b) / N).toFixed(2), 'p99 ms': +percentile(local, 0.99).toFixed(2), 'hot-SKU checkouts/s': localTp },
  '2PC (atomic)': { 'round trips': 9, 'avg ms': +(tpc.reduce((a, b) => a + b) / N).toFixed(2), 'p99 ms': +percentile(tpc, 0.99).toFixed(2), 'hot-SKU checkouts/s': tpcTp },
});

// ---- C. coordinator crash
async function crashCase(label, crashPoint, orderId) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--coordinator', JSON.stringify(NAMES), orderId, crashPoint], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.on('data', (d) => { if (String(d).includes('PREPARED')) resolve(); }));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.on('exit', resolve));

  const gid = `checkout:${orderId}`;
  const inDoubt = (await admin.query("SELECT database FROM pg_prepared_xacts WHERE gid LIKE '%' || $1 ORDER BY database", [gid])).rows.map((r) => r.database.replace(/_\d+$/, ''));

  // another customer wants the same SKU: the row lock belongs to a transaction no session owns
  const blocked = await db.inventory.connect();
  let attempt;
  const t = performance.now();
  try {
    await blocked.query('BEGIN');
    await blocked.query("SET LOCAL lock_timeout = '2s'");
    await blocked.query("UPDATE stock SET on_hand = on_hand - 1 WHERE sku = 'MUG-BLUE'");
    await blocked.query('ROLLBACK');
    attempt = 'succeeded';
  } catch (err) {
    await blocked.query('ROLLBACK').catch(() => {});
    attempt = `${err.message} after ${Math.round(performance.now() - t)} ms`;
  } finally { blocked.release(); }
  const readerSeesOrder = await exists(orderId);

  // recovery: ONLY the coordinator's log can decide. No log entry → presumed abort.
  const { rows } = await db.coord.query('SELECT decision FROM decisions WHERE gid = $1', [gid]);
  const decision = rows[0]?.decision === 'COMMIT' ? 'COMMIT' : 'ROLLBACK';
  await db.order.query(`${decision} PREPARED '${NAMES.order}:${gid}'`);
  await db.inventory.query(`${decision} PREPARED '${NAMES.inventory}:${gid}'`);

  console.log(`\n   ${label}`);
  console.log(`     in-doubt transactions after the kill: ${inDoubt.join(', ')}`);
  console.log(`     another reservation of the same SKU:   ${attempt}`);
  console.log(`     readers see the order?                 ${readerSeesOrder} (MVCC: readers are not blocked, they see the OLD state)`);
  console.log(`     coordinator log says:                  ${rows[0]?.decision ?? '(nothing)'} → recovery runs ${decision} PREPARED on both`);
  console.log(`     after recovery — order exists: ${await exists(orderId)}, in-doubt left: ${(await admin.query("SELECT count(*)::int AS n FROM pg_prepared_xacts WHERE gid LIKE '%' || $1", [gid])).rows[0].n}`);
}
console.log('\nC. The coordinator is SIGKILLed after both participants voted YES');
await crashCase('C1. killed BEFORE the decision was logged', 'before-decision', 'ord_c1');
await crashCase('C2. killed AFTER COMMIT was logged, before phase 2', 'after-decision', 'ord_c2');

for (const k of ['order', 'inventory', 'coord']) await db[k].end();
for (const name of Object.values(NAMES)) await admin.query(`DROP DATABASE ${name}`);
await admin.end();
