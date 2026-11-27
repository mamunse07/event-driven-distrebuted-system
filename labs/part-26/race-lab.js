#!/usr/bin/env node
/**
 * Part 26.3 lab — race conditions BEYOND one row (Part 15.1 already measured the single-row oversell).
 *
 *   A. MULTI-SKU DEADLOCKS. 40 orders, each for SKU-A and SKU-B, all at once. The natural loop
 *      "for each line: SELECT … FOR UPDATE, check, UPDATE" locks in the CUSTOMER's line order:
 *      order 1 holds A and waits for B, order 2 holds B and waits for A. PostgreSQL finds the cycle
 *      after deadlock_timeout (1 s) and kills one. ShopFlow sorts the SKUs first (stock.loadForUpdate).
 *
 *   B. THE REAL inventory-service UNDER A STORM. Its command handlers (inbox + domain + outbox, real
 *      PostgreSQL) get, all at once: 40 ReserveInventory commands for 3 SKUs × 10 units, many
 *      DELIVERED TWICE at the same moment (a RabbitMQ redelivery while the first is still running),
 *      some RE-SENT by the saga with a new messageId; then Commit / Release, some of them RACING
 *      each other for the same order. Afterwards every invariant is checked.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-26/race-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createCommand } from '@shopflow/messaging';
import { loadConfig } from '../../services/inventory-service/src/config.js';
import { buildContainer } from '../../services/inventory-service/src/container.js';
import { migrate } from '../../services/inventory-service/src/adapters/persistence/migrate.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `race_lab_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };

/** Deterministic PRNG: every run makes the same storm. */
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);

// ---------------------------------------------------------------- A. deadlocks
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 40 });
pool.on('error', () => {});
await pool.query('CREATE TABLE stock (sku TEXT PRIMARY KEY, on_hand INT NOT NULL)');
async function deadlockRun(sorted) {
  await pool.query("TRUNCATE stock; INSERT INTO stock VALUES ('SKU-A', 1000), ('SKU-B', 1000)");
  const stats = { deadlocks: 0, gaveUp: 0, latencies: [] };
  const order = async (i) => {
    const lines = i % 2 === 0 ? ['SKU-A', 'SKU-B'] : ['SKU-B', 'SKU-A'];    // as the customer added them
    const toLock = sorted ? [...lines].sort() : lines;
    const t0 = performance.now();
    for (let attempt = 1; ; attempt += 1) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        for (const sku of toLock) {
          await c.query('SELECT on_hand FROM stock WHERE sku = $1 FOR UPDATE', [sku]);
          await sleep(2);                                              // check / think
          await c.query('UPDATE stock SET on_hand = on_hand - 1 WHERE sku = $1', [sku]);
        }
        await c.query('COMMIT');
        stats.latencies.push(performance.now() - t0);
        return;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        if (err.code !== '40P01') throw err;
        stats.deadlocks += 1;
        if (attempt >= 10) { stats.gaveUp += 1; return; }             // a real client would see an error
      } finally { c.release(); }
    }
  };
  const t0 = performance.now();
  await Promise.all(Array.from({ length: 40 }, (_, i) => order(i)));
  const total = performance.now() - t0;
  const { rows } = await pool.query('SELECT sku, on_hand FROM stock ORDER BY sku');
  const lat = stats.latencies.sort((a, b) => a - b);
  return {
    'lock order': sorted ? 'sorted by SKU (ShopFlow)' : "customer's line order",
    'deadlocks (killed + retried)': stats.deadlocks,
    'orders that gave up (10 tries)': stats.gaveUp,
    'stock consistent': rows.every((r) => r.on_hand === 1000 - lat.length),
    'p50 ms': Math.round(lat[Math.floor(lat.length / 2)]),
    'max ms': Math.round(lat.at(-1)),
    'total ms': Math.round(total),
  };
}
const a = [await deadlockRun(false), await deadlockRun(true)];
console.log('A. 40 concurrent orders for SKU-A + SKU-B, half listing them B-first (deadlock_timeout = 1 s)');
console.table(a);
await pool.end();

// ---------------------------------------------------------------- B. the real inventory-service
await migrate(DATABASE_URL, quiet);
const c = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: 'i', JWT_AUDIENCE: 'a', JWKS_URL: 'http://unused.local/jwks', DATABASE_POOL_MAX: '20' }), { logger: quiet, jwks: {} });
const ctx = { requestId: 'lab', correlationId: 'lab' };
const SKUS = ['CAP-RED', 'MUG-BLUE', 'TEE-M'];
await c.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_lab', variants: SKUS.map((sku) => ({ sku })) } });
for (const sku of SKUS) await c.useCases.adjustStock({ sku, delta: 10, reason: 'RECEIVED', actor: 'ops', context: ctx });

const random = mulberry32(26);
const cmd = (type, payload, id = randomUUID()) => createCommand({ id, type, sentAt: new Date().toISOString(), sender: 'order-service', correlationId: `corr-${payload.orderId}`, payload });
const H = c.commandHandlers;
const outcome = { reserved: 0, failed: 0, duplicatesSkipped: 0, deadlocks: 0, unexpected: [], expectedConflicts: 0 };
const call = async (fn, command) => {
  try {
    const r = await fn(command);
    if (r?.duplicate) outcome.duplicatesSkipped += 1;
    return r;
  } catch (err) {
    if (err.code === '40P01') outcome.deadlocks += 1;
    else if (err.code === 'RESERVATION_NOT_FOUND') outcome.expectedConflicts += 1;   // commit after a release won
    else outcome.unexpected.push(`${err.code ?? ''} ${err.message}`);
    return null;
  }
};

// phase 1: the reserve storm
const orders = Array.from({ length: 40 }, (_, i) => {
  const picked = SKUS.filter(() => random() < 0.6);
  const lines = (picked.length ? picked : [SKUS[i % 3]]).map((sku) => ({ sku, quantity: 1 + Math.floor(random() * 2) }));
  lines.sort(() => random() - 0.5);                                   // customers list lines in any order
  return { orderId: `ord_${i}`, lines, duplicate: random() < 0.3, sagaRetry: random() < 0.2 };
});
const storm = [];
for (const o of orders) {
  const first = cmd('ReserveInventory', { orderId: o.orderId, lines: o.lines });
  storm.push(call(H.reserveInventory, first));
  if (o.duplicate) storm.push(call(H.reserveInventory, structuredClone(first)));             // same messageId, same moment
  if (o.sagaRetry) storm.push(call(H.reserveInventory, cmd('ReserveInventory', { orderId: o.orderId, lines: o.lines })));   // new messageId
}
await Promise.all(storm);

const reservedNow = async () => (await c.pool.query('SELECT sku, sum(quantity)::int AS q FROM reservations GROUP BY sku')).rows;
const levels = async () => (await c.pool.query('SELECT sku, on_hand FROM stock_items ORDER BY sku')).rows;
const afterReserve = { reserved: await reservedNow(), levels: await levels() };
const reservedOrders = (await c.pool.query('SELECT DISTINCT order_id FROM reservations')).rows.map((r) => r.order_id);

// phase 2: decisions, some racing
const decisions = [];
const decided = { committed: new Set(), released: new Set() };
for (const orderId of reservedOrders) {
  const skus = orders.find((o) => o.orderId === orderId).lines.map((l) => l.sku);
  const r = random();
  if (r < 0.5) { decisions.push(call(H.commitReservation, cmd('CommitReservation', { orderId, skus }))); decided.committed.add(orderId); }
  else if (r < 0.8) { decisions.push(call(H.releaseInventory, cmd('ReleaseInventory', { orderId, skus }))); decided.released.add(orderId); }
  else {                                                                  // a race the saga should never cause — but what if it does?
    decisions.push(call(H.commitReservation, cmd('CommitReservation', { orderId, skus })));
    decisions.push(call(H.releaseInventory, cmd('ReleaseInventory', { orderId, skus })));
  }
}
await Promise.all(decisions);

// ---- invariants
const { rows: outboxRows } = await c.pool.query("SELECT message_type, routing_key FROM outbox WHERE message_type IN ('InventoryReserved', 'InventoryReservationFailed')");
const answersPerOrder = new Map();
for (const r of outboxRows) answersPerOrder.set(r.routing_key, (answersPerOrder.get(r.routing_key) ?? 0) + 1);
const { rows: sales } = await c.pool.query("SELECT sku, -sum(delta)::int AS sold FROM stock_movements WHERE reason = 'SALE' GROUP BY sku");
const finalLevels = await levels();
const leftover = (await c.pool.query('SELECT count(*)::int AS n FROM reservations')).rows[0].n;
const soldOf = (sku) => sales.find((s) => s.sku === sku)?.sold ?? 0;
const checks = [
  ['reservations never exceeded stock (per SKU ≤ 10)', afterReserve.reserved.every((r) => r.q <= 10)],
  ['reserving did not change on_hand (still 10 each)', afterReserve.levels.every((l) => l.on_hand === 10)],
  ['one answer per distinct command; duplicates added none', orders.every((o) => answersPerOrder.get(o.orderId) === 1 + (o.sagaRetry ? 1 : 0))],
  ['on_hand = 10 − sold, never negative', finalLevels.every((l) => l.on_hand === 10 - soldOf(l.sku) && l.on_hand >= 0)],
  ['ledger = snapshot (Part 20 check)', (await c.stock.ledgerMismatches(c.pool)).length === 0],
  ['no reservation left behind', leftover === 0],
  ['no deadlocks', outcome.deadlocks === 0],
  ['no unexpected errors', outcome.unexpected.length === 0],
];
console.log('\nB. Real inventory-service handlers: 40 orders × 1–3 SKUs (3 SKUs × 10 units), duplicates and saga retries at once, then commit/release (some racing)');
console.table([{
  'reserve commands': storm.length,
  'orders reserved': reservedOrders.length,
  'duplicates skipped by inbox': outcome.duplicatesSkipped,
  'commit lost to a racing release': outcome.expectedConflicts,
  'units sold': SKUS.reduce((n, s) => n + soldOf(s), 0),
  'final on_hand': finalLevels.map((l) => `${l.sku}=${l.on_hand}`).join(' '),
}]);
console.table(checks.map(([invariant, ok]) => ({ invariant, result: ok ? 'PASS' : 'FAIL' })));
if (outcome.unexpected.length) console.log(outcome.unexpected.slice(0, 5));

await c.pool.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
