#!/usr/bin/env node
/**
 * Part 27.4 lab — retention by DELETE vs by DROP PARTITION, on an outbox-shaped table.
 *
 * 8 days of published outbox rows (3.2 M, 400 000 per day). The purge job removes the oldest day.
 *   1. one table, batched DELETE (exactly what purgePublishedOutbox does: 5 000 rows per statement)
 *   2. the same rows in a table PARTITIONED BY RANGE (created_at), one partition per day: DROP TABLE
 * Measured: time, WAL written (what replicas and backups must ship), table size afterwards, dead rows
 * left for VACUUM — and the price of partitioning: the pending-rows query must visit every partition.
 *
 *   node labs/part-27/partition-lab.js
 */
import pg from 'pg';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `partition_lab_${process.pid}`;
const PER_DAY = 400_000;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const db = new pg.Client({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`) });
await db.connect();
const COLS = `id UUID NOT NULL, kind TEXT NOT NULL, destination TEXT NOT NULL, routing_key TEXT NOT NULL, message_type TEXT NOT NULL,
  envelope JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL, published_at TIMESTAMPTZ, failed_at TIMESTAMPTZ, seq BIGSERIAL`;
const DAY0 = "date_trunc('day', now()) - interval '8 days'";
const rows = (table) => `INSERT INTO ${table} (id, kind, destination, routing_key, message_type, envelope, created_at, published_at)
  SELECT gen_random_uuid(), 'event', 'ordering.order-events.v1', 'ord_' || i, 'OrderCreated', '{"orderId":"ord_x","totalMinor":3998,"currency":"EUR"}',
         ${DAY0} + (i / ${PER_DAY}) * interval '1 day' + (i % ${PER_DAY}) * interval '200 ms', ${DAY0} + (i / ${PER_DAY}) * interval '1 day' + interval '1 s'
    FROM generate_series(0, ${8 * PER_DAY - 1}) i`;

// 1. plain table
await db.query(`CREATE TABLE outbox_plain (${COLS}, PRIMARY KEY (id))`);
await db.query('CREATE INDEX ON outbox_plain (published_at) WHERE published_at IS NOT NULL');
await db.query('CREATE INDEX ON outbox_plain (seq) WHERE published_at IS NULL AND failed_at IS NULL');
await db.query(rows('outbox_plain'));
// 2. partitioned by day (the PK must contain the partition key)
await db.query(`CREATE TABLE outbox_part (${COLS}, PRIMARY KEY (id, created_at)) PARTITION BY RANGE (created_at)`);
for (let d = 0; d < 9; d += 1) {
  await db.query(`CREATE TABLE outbox_part_d${d} PARTITION OF outbox_part FOR VALUES FROM (${DAY0} + interval '${d} days') TO (${DAY0} + interval '${d + 1} days')`);
}
await db.query('CREATE INDEX ON outbox_part (published_at) WHERE published_at IS NOT NULL');
await db.query('CREATE INDEX ON outbox_part (seq) WHERE published_at IS NULL AND failed_at IS NULL');
await db.query(rows('outbox_part'));
await db.query('VACUUM ANALYZE');

const lsn = async () => (await db.query('SELECT pg_current_wal_lsn() AS l')).rows[0].l;
const walMB = async (from) => Math.round(Number((await db.query('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1) AS b', [from])).rows[0].b) / 1048576);
const sizeMB = async (t) => Math.round(Number((await db.query('SELECT pg_total_relation_size($1) AS s', [t])).rows[0].s) / 1048576);
const dead = async (t) => Number((await db.query('SELECT coalesce(sum(n_dead_tup), 0) AS d FROM pg_stat_user_tables WHERE relname LIKE $1', [`${t}%`])).rows[0].d);
const cutoff = `${DAY0} + interval '1 day'`;

const out = [];
{ // DELETE, batched like purgePublishedOutbox
  const before = await sizeMB('outbox_plain');
  const l = await lsn();
  const t0 = performance.now();
  let deleted = 0;
  for (;;) {
    const { rowCount } = await db.query(`DELETE FROM outbox_plain WHERE ctid IN (
      SELECT ctid FROM outbox_plain WHERE published_at IS NOT NULL AND published_at < ${cutoff} LIMIT 5000)`);
    deleted += rowCount;
    if (rowCount < 5000) break;
  }
  const ms = performance.now() - t0;
  await db.query('SELECT pg_stat_force_next_flush()').catch(() => {});
  out.push({ method: 'batched DELETE (5 000 / statement)', 'rows removed': deleted, ms: Math.round(ms), 'WAL MB': await walMB(l), 'size before MB': before, 'size after MB': await sizeMB('outbox_plain'), 'dead rows for VACUUM': await dead('outbox_plain') });
}
{ // DROP the oldest partition
  const before = await sizeMB('outbox_part');
  const parts = async () => Number((await db.query("SELECT coalesce(sum(pg_total_relation_size(inhrelid)), 0) AS s FROM pg_inherits WHERE inhparent = 'outbox_part'::regclass")).rows[0].s);
  const beforeParts = Math.round((await parts()) / 1048576);
  const n = Number((await db.query('SELECT count(*) FROM outbox_part_d0')).rows[0].count);
  const l = await lsn();
  const t0 = performance.now();
  await db.query('DROP TABLE outbox_part_d0');
  const ms = performance.now() - t0;
  out.push({ method: 'DROP TABLE <oldest partition>', 'rows removed': n, ms: Math.round(ms), 'WAL MB': await walMB(l), 'size before MB': beforeParts || before, 'size after MB': Math.round((await parts()) / 1048576), 'dead rows for VACUUM': 0 });
}
console.log(`A. Remove the oldest day (${PER_DAY.toLocaleString('en')} rows) from 8 days of published outbox rows`);
console.table(out);

// the price: the hot query of Part 27.1 now visits every partition
const plan = async (t) => {
  const { rows: [r] } = await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT (SELECT count(*) FROM ${t} WHERE published_at IS NULL AND failed_at IS NULL) AS pending`);
  const p = r['QUERY PLAN'][0];
  let scans = 0;
  (function walk(x) { if (/Scan/.test(x['Node Type'])) scans += 1; (x.Plans ?? []).forEach(walk); })(p.Plan);
  return { table: t, 'index scans in plan': scans, ms: +p['Execution Time'].toFixed(3) };
};
console.log('\nB. The pending-rows query (outbox_pending_idx shape) on each table');
console.table([await plan('outbox_plain'), await plan('outbox_part')]);

await db.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
