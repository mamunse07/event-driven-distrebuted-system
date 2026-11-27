#!/usr/bin/env node
/**
 * Part 28.6 lab — "we removed the plaintext column": what is still on disk?
 *
 * The contract step of Part 28.3 ends with `DROP COLUMN payment_token`. Is the plaintext gone then?
 * 2 000 sagas with distinct plaintext tokens. After each step: CHECKPOINT, then count how many of the 2 000
 * tokens can still be found as bytes in the table's data file — and in the WAL written since the start.
 *   A. the backfill's way: UPDATE … SET payment_token = NULL → VACUUM → VACUUM FULL
 *   B. the contract's way: ALTER TABLE … DROP COLUMN payment_token → VACUUM → VACUUM FULL
 * Needs root (reads PostgreSQL's files under /var/lib/postgresql/16/main).
 *   node labs/part-28/forget-lab.js
 */
import pg from 'pg';
import { readFileSync, readdirSync } from 'node:fs';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DATA = '/var/lib/postgresql/16/main';
const N = 2_000;
const DB = `forget_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const db = new pg.Client({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`) });
await db.connect();

const tokens = Array.from({ length: N }, (_, i) => `tok_live_${String(i).padStart(5, '0')}_${Math.random().toString(36).slice(2, 10)}`);
const countIn = (buf) => tokens.filter((t) => buf.includes(t)).length;
async function heap(table) {
  await db.query('CHECKPOINT');
  const { rows: [r] } = await db.query('SELECT pg_relation_filepath($1) AS p', [table]);
  return countIn(readFileSync(`${DATA}/${r.p}`));
}
async function walSince(lsn) {
  await db.query('CHECKPOINT');
  const { rows: [r] } = await db.query('SELECT pg_walfile_name($1) AS first', [lsn]);
  const files = readdirSync(`${DATA}/pg_wal`).filter((f) => /^[0-9A-F]{24}$/.test(f) && f >= r.first).sort();
  return countIn(Buffer.concat(files.map((f) => readFileSync(`${DATA}/pg_wal/${f}`))));
}

async function run(label, table, steps) {
  await db.query(`CREATE TABLE ${table} (order_id TEXT PRIMARY KEY, payment_token TEXT, contact_email TEXT)`);
  const { rows: [{ lsn }] } = await db.query('SELECT pg_current_wal_lsn() AS lsn');
  await db.query(`INSERT INTO ${table} SELECT 'ord_' || i, t, 'k@example.com' FROM unnest($1::text[]) WITH ORDINALITY AS u(t, i)`, [tokens]);
  const out = [{ case: label, step: 'after INSERT', 'tokens in table file': await heap(table), 'tokens in WAL': await walSince(lsn) }];
  for (const [step, sql] of steps) {
    await db.query(sql);
    out.push({ case: '', step, 'tokens in table file': await heap(table), 'tokens in WAL': await walSince(lsn) });
  }
  return out;
}

const rows = [
  ...(await run('A. wipe the value', 'sagas_a', [
    ['UPDATE … SET payment_token = NULL', 'UPDATE sagas_a SET payment_token = NULL'],
    ['VACUUM', 'VACUUM sagas_a'],
    ['VACUUM FULL (table rewritten)', 'VACUUM FULL sagas_a'],
  ])),
  ...(await run('B. contract step', 'sagas_b', [
    ['ALTER TABLE … DROP COLUMN payment_token', 'ALTER TABLE sagas_b DROP COLUMN payment_token'],
    ['VACUUM', 'VACUUM sagas_b'],
    ['VACUUM FULL (table rewritten)', 'VACUUM FULL sagas_b'],
  ])),
];
await db.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
console.log(`${N} plaintext tokens: how many can still be read from disk? (WAL: segments written since the INSERT, still in pg_wal)`);
console.table(rows);
