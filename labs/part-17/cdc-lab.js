#!/usr/bin/env node
/**
 * Part 17.7 lab — what CDC (Debezium) reads underneath: PostgreSQL LOGICAL DECODING of the WAL.
 * Debezium itself is a Kafka Connect plugin (JVM, Docker) and cannot run in this book's
 * environment; this lab uses the same server feature through SQL, with the built-in
 * `test_decoding` output plugin (Debezium uses `pgoutput`, same mechanism, binary format).
 *
 *   1. what a replication slot sees: committed changes only, in COMMIT order, INSERT and DELETE
 *      (the "insert then delete in the same transaction" outbox variant leaves the table empty)
 *   2. the operational price: a slot nobody reads PINS the WAL — disk grows until it is consumed
 *
 * Needs wal_level = logical (default: replica):
 *   ALTER SYSTEM SET wal_level = logical;  -- then restart PostgreSQL
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-17/cdc-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `cdc_lab_${process.pid}`;
const SLOT = `cdc_lab_slot_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
const { rows: [{ wal_level: walLevel }] } = await admin.query('SHOW wal_level');
if (walLevel !== 'logical') {
  console.error(`wal_level = ${walLevel}; logical decoding needs wal_level = logical (see the header).`);
  process.exit(1);
}
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 5 });
await pool.query(`CREATE TABLE outbox (id UUID PRIMARY KEY, routing_key TEXT NOT NULL, message_type TEXT NOT NULL,
                  envelope JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await pool.query("SELECT pg_create_logical_replication_slot($1, 'test_decoding')", [SLOT]);

const insert = (c, type) => c.query('INSERT INTO outbox (id, routing_key, message_type, envelope) VALUES ($1, $2, $3, $4)',
  [randomUUID(), 'ord_1', type, { type }]);

// ---------------------------------------------------------------- 1. what the slot sees
const t2 = await pool.connect();
const t1 = await pool.connect();
await t2.query('BEGIN'); await insert(t2, 'B (began first, commits second)');
await t1.query('BEGIN'); await insert(t1, 'A (began second, commits first)');
await t1.query('COMMIT');
await t2.query('COMMIT');
const rolled = await pool.connect();
await rolled.query('BEGIN'); await insert(rolled, 'ROLLED BACK — never visible'); await rolled.query('ROLLBACK');
// Debezium's "outbox without a table": insert and delete in the same transaction
const tx = await pool.connect();
await tx.query('BEGIN'); await insert(tx, 'C (inserted and deleted in one tx)');
await tx.query("DELETE FROM outbox WHERE message_type LIKE 'C%'"); await tx.query('COMMIT');
t1.release(); t2.release(); rolled.release(); tx.release();

const { rows: changes } = await pool.query('SELECT lsn, xid, data FROM pg_logical_slot_get_changes($1, NULL, NULL)', [SLOT]);
console.log('\n1. pg_logical_slot_get_changes() — what a CDC connector receives');
for (const c of changes) {
  const short = c.data.replace(/envelope\[jsonb\]:'[^']*'/, "envelope[jsonb]:'…'").replace(/id\[uuid\]:'[^']*'/, "id:'…'").replace(/created_at\[[^\]]*\]:'[^']*'/, '');
  console.log(`   ${c.lsn.padEnd(11)} ${short.slice(0, 120)}`);
}
const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM outbox');
console.log(`   rows left in the outbox table: ${n}  ·  "B" began first but A is streamed first: COMMIT order, not start order`);

// ---------------------------------------------------------------- 2. a slot nobody reads
const retained = async () => (await admin.query(
  'SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint AS bytes FROM pg_replication_slots WHERE slot_name = $1', [SLOT])).rows[0].bytes;
const mb = (b) => `${(Number(b) / 1024 / 1024).toFixed(1)} MB`;
const rows2 = [{ moment: 'slot just consumed', 'WAL pinned by the slot': mb(await retained()) }];
for (let i = 0; i < 4; i += 1) {
  await pool.query(`INSERT INTO outbox (id, routing_key, message_type, envelope)
                    SELECT gen_random_uuid(), 'ord_' || g, 'OrderCreated', jsonb_build_object('pad', repeat('x', 400))
                      FROM generate_series(1, 25000) g`);
  rows2.push({ moment: `+${(i + 1) * 25_000} outbox rows, connector DOWN`, 'WAL pinned by the slot': mb(await retained()) });
}
// consuming moves confirmed_flush_lsn at once; restart_lsn (what pins WAL) follows at the next
// running-xacts record — logged by checkpoints and every 15 s by bgwriter, forced here
await pool.query("SELECT count(*) FROM pg_logical_slot_get_changes($1, NULL, NULL)", [SLOT]);
await admin.query('CHECKPOINT');
await admin.query('SELECT pg_log_standby_snapshot()');
await pool.query("SELECT count(*) FROM pg_logical_slot_get_changes($1, NULL, NULL)", [SLOT]);
rows2.push({ moment: 'connector back, slot consumed', 'WAL pinned by the slot': mb(await retained()) });
console.log('\n2. A replication slot that nobody reads keeps every WAL segment since its position');
console.table(rows2);

await pool.query('SELECT pg_drop_replication_slot($1)', [SLOT]);
await pool.end();
await sleep(100);
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
