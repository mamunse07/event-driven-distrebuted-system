#!/usr/bin/env node
/**
 * Part 15.2–15.3 lab — checkout across THREE databases and a payment provider, with no
 * coordination: each step is its own local ACID transaction, as in a monolith that was split.
 *
 *   order_db:     INSERT order PENDING                 (step 1)
 *   inventory_db: reserve stock                        (step 2)
 *   PayFast:      charge the card                      (step 3, external, not a database)
 *   payment_db:   INSERT payment record                (step 4)
 *   order_db:     UPDATE order → CONFIRMED             (step 5)
 *
 * The process "crashes" after step k (k = 1..4) for 100 checkouts each, then we audit the four
 * stores. Each step has already COMMITTED when the crash happens, so stopping the function there
 * is exactly what a SIGKILL would leave behind.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-15/dual-write-lab.js
 */
import pg from 'pg';
import { createFakePayFast } from '../../services/payment-service/src/adapters/psp/fake-payfast.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const urlFor = (db) => ADMIN_URL.replace(/\/[^/]*$/, `/${db}`);
const NAMES = { order: `dw_order_${process.pid}`, inventory: `dw_inventory_${process.pid}`, payment: `dw_payment_${process.pid}` };
const PER_CRASH_POINT = 100;

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
for (const db of Object.values(NAMES)) await admin.query(`CREATE DATABASE ${db}`);
const db = Object.fromEntries(Object.entries(NAMES).map(([k, name]) => [k, new pg.Pool({ connectionString: urlFor(name), max: 5 })]));

await db.order.query("CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL, total INT NOT NULL)");
await db.inventory.query('CREATE TABLE stock (sku TEXT PRIMARY KEY, on_hand INT NOT NULL)');
await db.inventory.query('CREATE TABLE reservations (order_id TEXT PRIMARY KEY, sku TEXT NOT NULL, quantity INT NOT NULL)');
await db.payment.query('CREATE TABLE payments (order_id TEXT PRIMARY KEY, provider_ref TEXT NOT NULL, amount INT NOT NULL)');
await db.inventory.query("INSERT INTO stock VALUES ('MUG-BLUE', 100000)");

// ---- 0. "Just use one transaction": PostgreSQL cannot even reference the other database.
let crossDb;
try {
  await db.order.query(`SELECT * FROM ${NAMES.inventory}.public.stock`);
} catch (err) {
  crossDb = err.message;
}

// ---- 1–4. the naive checkout, crashing after step `crashAfter`
const psp = createFakePayFast();
class Crash extends Error {}

async function checkout(orderId, crashAfter) {
  const step = (n) => { if (n === crashAfter) throw new Crash(); };
  await db.order.query("INSERT INTO orders VALUES ($1, 'PENDING', 899)", [orderId]);
  step(1);
  const inv = await db.inventory.connect();         // one local ACID transaction in inventory_db
  try {
    await inv.query('BEGIN');
    await inv.query("UPDATE stock SET on_hand = on_hand - 1 WHERE sku = 'MUG-BLUE' AND on_hand >= 1");
    await inv.query("INSERT INTO reservations VALUES ($1, 'MUG-BLUE', 1)", [orderId]);
    await inv.query('COMMIT');
  } finally { inv.release(); }
  step(2);
  const charge = await psp.charge({ idempotencyKey: `pay_${orderId}`, amount: 899, currency: 'EUR', paymentToken: 'tok_ok' });
  step(3);
  await db.payment.query('INSERT INTO payments VALUES ($1, $2, 899)', [orderId, charge.providerRef]);
  step(4);
  await db.order.query("UPDATE orders SET status = 'CONFIRMED' WHERE id = $1", [orderId]);
}

for (let crashAfter = 0; crashAfter <= 4; crashAfter += 1) {
  for (let i = 0; i < PER_CRASH_POINT; i += 1) {   // crashAfter 0 = no crash (control group)
    try { await checkout(`ord_c${crashAfter}_${i}`, crashAfter); } catch (err) { if (!(err instanceof Crash)) throw err; }
  }
}

// ---- audit: what does each store believe, per crash point?
const [orders, reservations, payments] = await Promise.all([
  db.order.query('SELECT id, status FROM orders'),
  db.inventory.query('SELECT order_id FROM reservations'),
  db.payment.query('SELECT order_id FROM payments'),
]);
const status = new Map(orders.rows.map((r) => [r.id, r.status]));
const reserved = new Set(reservations.rows.map((r) => r.order_id));
const recorded = new Set(payments.rows.map((r) => r.order_id));
const charged = new Set(psp.ledger.map((c) => c.idempotencyKey.slice(4)));

const STEP = ['none (control)', '1 order saved', '2 stock reserved', '3 card charged', '4 payment recorded'];
const rows = [];
for (let crashAfter = 0; crashAfter <= 4; crashAfter += 1) {
  const ids = [...status.keys()].filter((id) => id.startsWith(`ord_c${crashAfter}_`));
  const count = (pred) => ids.filter(pred).length;
  rows.push({
    'crash after step': STEP[crashAfter],
    'orders CONFIRMED': count((id) => status.get(id) === 'CONFIRMED'),
    'stuck PENDING': count((id) => status.get(id) === 'PENDING'),
    'stock held, order not confirmed': count((id) => reserved.has(id) && status.get(id) !== 'CONFIRMED'),
    'CARD CHARGED, order not confirmed': count((id) => charged.has(id) && status.get(id) !== 'CONFIRMED'),
    'charged, no payment record': count((id) => charged.has(id) && !recorded.has(id)),
  });
}

console.log('\n0. One ACID transaction across two service databases?');
console.log(`   SELECT * FROM ${NAMES.inventory}.public.stock  (from order_db)\n   → ERROR: ${crossDb}`);
console.log(`\n1–4. ${PER_CRASH_POINT} checkouts per crash point; every step is a committed local transaction`);
console.table(rows);

for (const p of Object.values(db)) await p.end();
for (const name of Object.values(NAMES)) await admin.query(`DROP DATABASE ${name}`);
await admin.end();
