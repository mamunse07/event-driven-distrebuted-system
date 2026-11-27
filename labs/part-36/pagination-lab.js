// Part 36.3 lab — offset vs keyset on order-service's REAL schema (its migrations), in PostgreSQL 16.
//   1. cost: page 1 and page 5 000 of one customer's 100 000 orders — EXPLAIN (ANALYZE, BUFFERS)
//   2. correctness: new orders arrive while a client pages — OFFSET repeats rows, the keyset cursor does not
//   3. a filter on a rare status: the index has no status, so "the next 20 CANCELLED" may read many rows
// Run: ADMIN_DATABASE_URL=postgresql://postgres:…@localhost:5432/postgres node labs/part-36/pagination-lab.js
import pg from 'pg';
import { migrate } from '../../services/order-service/src/adapters/persistence/migrate.js';

const ADMIN = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = 'pagination_lab';
const URL_ = ADMIN.replace(/\/[^/]*$/, `/${DB}`);
const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
const admin = new pg.Client({ connectionString: ADMIN });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
await admin.query(`CREATE DATABASE ${DB}`);
await migrate(URL_, silent);
const db = new pg.Client({ connectionString: URL_ });
await db.connect();

// 100 000 orders of one busy customer (think: a B2B account) + 400 000 of 4 000 others; 1 % CANCELLED, spread out
await db.query(`
  INSERT INTO orders (id, customer_id, status, currency, total_minor, shipping_address, created_at)
  SELECT 'ord_' || lpad(g::text, 7, '0'),
         CASE WHEN g <= 100000 THEN 'cus_busy' ELSE 'cus_' || (g % 4000) END,
         CASE WHEN g % 100 = 0 THEN 'CANCELLED' ELSE 'CONFIRMED' END,
         'EUR', 1999, '{}', timestamptz '2026-01-01' + g * interval '1 minute'
  FROM generate_series(1, 500000) g`);
await db.query('ANALYZE orders');
console.log('rows: 500 000 (cus_busy: 100 000, 1 % CANCELLED)\n');

async function explain(label, sql, params) {
  const { rows } = await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  const plan = rows[0]['QUERY PLAN'][0];
  const top = plan.Plan;
  const walk = (n) => [n, ...(n.Plans ?? []).flatMap(walk)];
  const scan = walk(top).find((n) => /Scan/.test(n['Node Type']));
  console.log(`  ${label.padEnd(44)} ${plan['Execution Time'].toFixed(2).padStart(8)} ms   buffers ${String(top['Shared Hit Blocks'] + (top['Shared Read Blocks'] ?? 0)).padStart(6)}   rows read ${String((scan['Actual Rows'] + (scan['Rows Removed by Filter'] ?? 0)) * (scan['Actual Loops'] ?? 1)).padStart(7)}   ${scan['Node Type']}${scan['Index Name'] ? ` (${scan['Index Name']})` : ''}`);
}
const base = `SELECT * FROM orders WHERE customer_id = 'cus_busy'`;
console.log('1. cost — page 1 and page 5 000 (20 per page) of cus_busy, newest first');
for (let i = 0; i < 3; i += 1) await db.query(`${base} ORDER BY created_at DESC, id DESC OFFSET 99980 LIMIT 20`);   // warm the cache
await explain('OFFSET 0      LIMIT 20', `${base} ORDER BY created_at DESC, id DESC OFFSET 0 LIMIT 20`);
await explain('OFFSET 99 980 LIMIT 20', `${base} ORDER BY created_at DESC, id DESC OFFSET 99980 LIMIT 20`);
const { rows: [deep] } = await db.query(`${base} ORDER BY created_at DESC, id DESC OFFSET 99979 LIMIT 1`);
await explain('keyset, page 5 000 (after the 99 980th row)', `${base} AND (created_at, id) < ($1, $2) ORDER BY created_at DESC, id DESC LIMIT 20`, [deep.created_at, deep.id]);

console.log('\n2. correctness — a client reads page 1 (20 rows), 5 orders arrive, it reads page 2');
const page = (sql, p = []) => db.query(sql, p).then((r) => r.rows.map((x) => x.id));
const p1 = await page(`${base} ORDER BY created_at DESC, id DESC LIMIT 20`);
const { rows: [last] } = await db.query('SELECT created_at, id FROM orders WHERE id = $1', [p1.at(-1)]);
await db.query(`INSERT INTO orders (id, customer_id, status, currency, total_minor, shipping_address, created_at)
  SELECT 'ord_new_' || g, 'cus_busy', 'PENDING', 'EUR', 1999, '{}', timestamptz '2030-01-01' + g * interval '1 second' FROM generate_series(1, 5) g`);
const offset2 = await page(`${base} ORDER BY created_at DESC, id DESC OFFSET 20 LIMIT 20`);
const keyset2 = await page(`${base} AND (created_at, id) < ($1, $2) ORDER BY created_at DESC, id DESC LIMIT 20`, [last.created_at, last.id]);
const dup = (p2) => p2.filter((id) => p1.includes(id));
console.log(`  OFFSET 20: ${dup(offset2).length} of 20 rows on page 2 were already on page 1 (${dup(offset2).slice(0, 2).join(', ')}, …)`);
console.log(`  keyset:    ${dup(keyset2).length} repeated; page 2 starts right after ${p1.at(-1)}: ${keyset2[0]}`);
console.log('  (the new orders appear on a fresh page 1 — where a newest-first list shows them)');

console.log('\n3. a filter the index does not cover — status=CANCELLED (1 %), newest first');
await db.query('ANALYZE orders');
await explain('status=CANCELLED, page 1', `${base} AND status = 'CANCELLED' ORDER BY created_at DESC, id DESC LIMIT 20`);
await explain('status=PENDING (5 rows exist), page 1', `${base} AND status = 'PENDING' ORDER BY created_at DESC, id DESC LIMIT 20`);
await explain('status=AWAITING_PAYMENT (none), page 1', `${base} AND status = 'AWAITING_PAYMENT' ORDER BY created_at DESC, id DESC LIMIT 20`);
await db.query('CREATE INDEX lab_customer_status_created ON orders (customer_id, status, created_at DESC, id DESC)');
await db.query('ANALYZE orders');
console.log('  … with an index (customer_id, status, created_at DESC, id DESC):');
await explain('status=AWAITING_PAYMENT (none), page 1', `${base} AND status = 'AWAITING_PAYMENT' ORDER BY created_at DESC, id DESC LIMIT 20`);
await explain('status=CANCELLED, page 1', `${base} AND status = 'CANCELLED' ORDER BY created_at DESC, id DESC LIMIT 20`);
const { rows: [size] } = await db.query(`SELECT pg_size_pretty(pg_relation_size('lab_customer_status_created')) s, pg_size_pretty(pg_relation_size('orders_customer_created_idx')) o`);
console.log(`  index size: ${size.s} (the existing customer index: ${size.o})`);

await db.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
