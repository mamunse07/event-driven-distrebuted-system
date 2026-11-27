#!/usr/bin/env node
/**
 * Part 28.4 lab — turn the LIVE outbox into a table partitioned by day (the plan of Part 27.4), while
 * checkouts write to it and two publishers drain it. No downtime, no copy of the old rows.
 *
 * Idea: the existing table BECOMES the first partition (everything before tomorrow 00:00). For ATTACH to be
 * instant, every slow check is done beforehand, without blocking writes:
 *   1. CREATE UNIQUE INDEX CONCURRENTLY … (id, created_at)       a partitioned table's unique key must contain the partition key
 *   2. ADD CONSTRAINT … UNIQUE USING INDEX                       turns that index into a constraint, so ATTACH can reuse it
 *   3. ADD CONSTRAINT … CHECK (created_at < tomorrow) NOT VALID, then VALIDATE (writes continue)
 *                                                                → ATTACH need not scan the table to prove the bound
 *   4. ONE short transaction (lock_timeout 500 ms, retried): rename the table to outbox_p0, create the partitioned
 *      `outbox` with the same columns, indexes and NOTIFY trigger, ATTACH outbox_p0, create the next 3 days.
 * The application code does not change: it still writes to and reads from `outbox`.
 *
 * Measured per step: duration, the slowest checkout INSERT meanwhile, errors. At the end: every row written
 * during the lab published exactly once, in seq order.
 *   node labs/part-28/outbox-partition-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOutboxPublisher, OUTBOX_PUBLISHER_DDL } from '@shopflow/messaging';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `outbox_partition_lab_${process.pid}`;
const url = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const SEED = 1_000_000;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const ddl = new pg.Client({ connectionString: url, application_name: 'migration' });
await ddl.connect();
await ddl.query(`CREATE TABLE outbox (
  id UUID PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('event', 'command')), destination TEXT NOT NULL,
  routing_key TEXT NOT NULL, message_type TEXT NOT NULL, envelope JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ)`);
await ddl.query(OUTBOX_PUBLISHER_DDL);
await ddl.query(`INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope, created_at, published_at)
  SELECT gen_random_uuid(), 'event', 'ordering.order-events.v1', 'ord_' || g, 'OrderCreated', '{"orderId":"ord_x"}',
         now() - interval '6 days' + g * interval '0.5 s', now() - interval '6 days' + g * interval '0.5 s'
    FROM generate_series(1, ${SEED}) g`);
await ddl.query('VACUUM ANALYZE outbox');

// ---- live traffic: 8 checkout writers, 2 publishers (transaction-scoped leadership, Part 27)
const pool = new pg.Pool({ connectionString: url, max: 20 });
pool.on('error', () => {});
let writing = true;
let phase = 'before';
const stats = new Map();
const statFor = (p) => { if (!stats.has(p)) stats.set(p, { inserts: 0, maxMs: 0, errors: 0, firstError: null }); return stats.get(p); };
const written = new Set();
const writers = Array.from({ length: 8 }, async (_, w) => {
  while (writing) {
    const id = randomUUID();
    const s = performance.now();
    const st = statFor(phase);
    try {
      await pool.query(`INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope)
                        VALUES ($1, 'event', 'ordering.order-events.v1', $2, 'OrderCreated', '{}')`, [id, `w${w}`]);   // one key per writer: its rows are written one after another
      written.add(id);
      st.inserts += 1;
      st.maxMs = Math.max(st.maxMs, performance.now() - s);
    } catch (err) { st.errors += 1; st.firstError ??= err.message; }
    await sleep(2);
  }
});
const sent = [];
const transports = { event: async (rows) => { for (const r of rows) sent.push({ id: r.id, seq: Number(r.seq), key: r.routing_key }); } };
const publishers = [1, 2].map((i) => createOutboxPublisher({ pool, service: 'order-service', transports, logger: quiet, pollIntervalMs: 50, batchSize: 100, listen: i === 1 }));
for (const p of publishers) await p.start();

const steps = [];
async function step(name, fn) {
  phase = name;
  const t = performance.now();
  const extra = await fn();
  steps.push({ step: name, ms: Math.round(performance.now() - t), attempts: extra?.attempts });
}
await sleep(1_000);
const { rows: [{ b }] } = await ddl.query("SELECT (date_trunc('day', now()) + interval '1 day')::text AS b");

await step('1. CREATE UNIQUE INDEX CONCURRENTLY (id, created_at)', () => ddl.query('CREATE UNIQUE INDEX CONCURRENTLY outbox_id_created_at_key ON outbox (id, created_at)'));
await ddl.query('SET lock_timeout = 500');
await step('2. ADD CONSTRAINT … UNIQUE USING INDEX', () => ddl.query('ALTER TABLE outbox ADD CONSTRAINT outbox_id_created_at_key UNIQUE USING INDEX outbox_id_created_at_key'));
await step('3a. ADD CHECK (created_at < tomorrow) NOT VALID', () => ddl.query(`ALTER TABLE outbox ADD CONSTRAINT outbox_p0_bound CHECK (created_at < '${b}') NOT VALID`));
await step('3b. VALIDATE CONSTRAINT (scan, writes continue)', () => ddl.query('ALTER TABLE outbox VALIDATE CONSTRAINT outbox_p0_bound'));
await step('4. swap: rename, partitioned outbox, ATTACH, 3 new days', async () => {
  const day = (n) => `('${b}'::timestamptz + interval '${n} day')`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ddl.query('BEGIN');
      await ddl.query('ALTER TABLE outbox RENAME TO outbox_p0');
      await ddl.query('CREATE TABLE outbox (LIKE outbox_p0 INCLUDING DEFAULTS) PARTITION BY RANGE (created_at)');
      await ddl.query("ALTER TABLE outbox ADD CONSTRAINT outbox_kind_check CHECK (kind IN ('event', 'command'))");
      await ddl.query('ALTER TABLE outbox ADD CONSTRAINT outbox_key UNIQUE (id, created_at)');
      await ddl.query('CREATE INDEX outbox_pending_pidx ON outbox (seq) WHERE published_at IS NULL AND failed_at IS NULL');
      await ddl.query('CREATE INDEX outbox_published_at_pidx ON outbox (published_at) WHERE published_at IS NOT NULL');
      await ddl.query('CREATE INDEX outbox_parked_pidx ON outbox (seq) WHERE failed_at IS NOT NULL');
      await ddl.query(`ALTER TABLE outbox ATTACH PARTITION outbox_p0 FOR VALUES FROM (MINVALUE) TO ('${b}')`);
      for (let d = 0; d < 3; d += 1) {
        await ddl.query(`CREATE TABLE outbox_d${d} PARTITION OF outbox FOR VALUES FROM ${day(d)} TO ${day(d + 1)}`);
      }
      await ddl.query('DROP TRIGGER outbox_notify ON outbox_p0');
      await ddl.query('CREATE TRIGGER outbox_notify AFTER INSERT ON outbox FOR EACH STATEMENT EXECUTE FUNCTION outbox_notify()');
      await ddl.query('COMMIT');
      return { attempts: attempt };
    } catch (err) {
      await ddl.query('ROLLBACK');
      if (err.code !== '55P03') throw err;
      await sleep(200);
    }
  }
});
phase = 'after';
await sleep(1_500);
writing = false;
await Promise.all(writers);
await sleep(1_000);
for (const p of publishers) await p.stop();

const ids = sent.map((s) => s.id);
const once = new Set(ids);
const lastSeq = new Map();
let outOfOrder = 0;                                       // per key (the guarantee of Part 17): a row sent after a LATER row of its key
for (const s of sent) { if ((lastSeq.get(s.key) ?? -1) > s.seq) outOfOrder += 1; lastSeq.set(s.key, Math.max(lastSeq.get(s.key) ?? -1, s.seq)); }
const { rows: parts } = await ddl.query("SELECT inhrelid::regclass::text AS p FROM pg_inherits WHERE inhparent = 'outbox'::regclass ORDER BY 1");
const { rows: [plan] } = await ddl.query('EXPLAIN (FORMAT JSON) SELECT id FROM outbox WHERE published_at IS NULL AND failed_at IS NULL ORDER BY seq LIMIT 200 FOR UPDATE SKIP LOCKED');
const nodes = [];
(function walk(n) { nodes.push(n['Node Type'] + (n['Index Name'] ? ` ${n['Index Name']}` : '')); (n.Plans ?? []).forEach(walk); })(plan['QUERY PLAN'][0].Plan);
await pool.end();
await ddl.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();

console.log(`Live outbox (${SEED.toLocaleString('en')} old rows) → partitioned by day; 8 writers and 2 publishers running throughout`);
console.table(steps.map((s) => ({ ...s, 'checkout INSERTs meanwhile': statFor(s.step).inserts, 'slowest INSERT ms': Math.round(statFor(s.step).maxMs), 'INSERT errors': statFor(s.step).errors, attempts: s.attempts ?? 1 })));
console.table([{
  'rows written during the lab': written.size,
  'published': once.size,
  'published twice': ids.length - once.size,
  'written but never published': [...written].filter((id) => !once.has(id)).length,
  'out of order per key': outOfOrder,
  'INSERT errors (all phases)': [...stats.values()].reduce((a, s) => a + s.errors, 0),
  'first error': [...stats.values()].find((s) => s.firstError)?.firstError ?? '—',
}]);
console.log(`partitions: ${parts.map((p) => p.p).join(', ')}`);
console.log(`publisher's batch query now: ${nodes.join(' → ')}`);
