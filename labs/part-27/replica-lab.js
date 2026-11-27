#!/usr/bin/env node
/**
 * Part 27.3 lab — a real streaming replica (PostgreSQL 16, async), and reads right after writes.
 *
 *   A. LAG: quiet, and while 8 writers insert 1 KB rows as fast as they can (6 s).
 *   B. READ-AFTER-WRITE: insert on the primary, read the row back at once — 1 000 times, under load.
 *        1. read from the replica                         (what a naive "reads go to replicas" does)
 *        2. read from the replica only after it replayed the write's LSN (createCausalReader, ≤ 50 ms wait)
 *        3. synchronous_commit = remote_apply             (the primary waits until the replica APPLIED)
 *
 *   REPLICA_URL=postgresql://postgres:postgres@127.0.0.1:5433/postgres node labs/part-27/replica-lab.js
 * Setup: pg_basebackup -R into a new data directory, start it on port 5433 (see the chapter).
 */
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { currentLsn, createCausalReader } from '@shopflow/postgres';

const PRIMARY = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const REPLICA = process.env.REPLICA_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
const DB = `replica_lab_${process.pid}`;
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : 0);
const on = (url) => url.replace(/\/[^/]*$/, `/${DB}`);

const admin = new pg.Client({ connectionString: PRIMARY });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const primary = new pg.Pool({ connectionString: on(PRIMARY), max: 12 });
primary.on('error', () => {});
await primary.query('CREATE TABLE notes (id BIGSERIAL PRIMARY KEY, body TEXT NOT NULL)');
for (let i = 0; i < 100; i += 1) { try { const r = new pg.Client({ connectionString: on(REPLICA) }); await r.connect(); await r.query('SELECT 1 FROM notes LIMIT 1'); await r.end(); break; } catch { await sleep(100); } }
const replica = new pg.Pool({ connectionString: on(REPLICA), max: 4 });
replica.on('error', () => {});

let loading = false;
async function load() {
  loading = true;
  const body = 'x'.repeat(1024);
  const writers = Array.from({ length: 8 }, async () => { while (loading) await primary.query('INSERT INTO notes (body) VALUES ($1)', [body]); });
  return async () => { loading = false; await Promise.all(writers); };
}
async function sampleLag(ms) {
  const lag = [];
  const bytes = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const { rows: [r] } = await admin.query(`SELECT extract(epoch FROM replay_lag) * 1000 AS lag_ms, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)::bigint AS behind
      FROM pg_stat_replication LIMIT 1`);
    lag.push(Number(r?.lag_ms ?? 0)); bytes.push(Number(r?.behind ?? 0));
    await sleep(50);
  }
  return { 'replay lag p50 ms': +pct(lag, 0.5).toFixed(1), 'replay lag p99 ms': +pct(lag, 0.99).toFixed(1), 'max ms': +Math.max(...lag).toFixed(1), 'WAL behind p99 KB': Math.round(pct(bytes, 0.99) / 1024) };
}

// ---- A
const quiet = await sampleLag(2_000);
const stop = await load();
const busy = await sampleLag(6_000);
console.log('A. Replication lag (async streaming, same machine)');
console.table([{ state: 'quiet', ...quiet }, { state: '8 writers, 1 KB rows', ...busy }]);

// ---- B (load keeps running)
async function readAfterWrite(variant) {
  const reader = createCausalReader({ primary, replica, maxWaitMs: 50 });
  const c = await primary.connect();
  if (variant === 'remote_apply') await c.query('SET synchronous_commit = remote_apply');
  let misses = 0;
  const commitMs = [];
  const readMs = [];
  for (let i = 0; i < 1_000; i += 1) {
    const t0 = performance.now();
    const { rows: [w] } = await c.query('INSERT INTO notes (body) VALUES ($1) RETURNING id', ['mine']);
    const lsn = variant === 'causal' ? await currentLsn(c) : null;
    const t1 = performance.now();
    const res = variant === 'causal'
      ? await reader.query('SELECT id FROM notes WHERE id = $1', [w.id], { minLsn: lsn })
      : await replica.query('SELECT id FROM notes WHERE id = $1', [w.id]);
    readMs.push(performance.now() - t1);
    commitMs.push(t1 - t0);
    if (res.rowCount === 0) misses += 1;
  }
  c.release();
  return {
    variant: { naive: '1. replica, no check', causal: '2. replica after LSN (≤ 50 ms), else primary', remote_apply: '3. synchronous_commit = remote_apply' }[variant],
    'stale reads (row missing)': misses,
    'served by replica': variant === 'causal' ? reader.stats.replica : 1_000,
    'fell back to primary': variant === 'causal' ? reader.stats.primaryFallback : 0,
    'write p50 ms': +pct(commitMs, 0.5).toFixed(2),
    'read p50 ms': +pct(readMs, 0.5).toFixed(2),
    'read p99 ms': +pct(readMs, 0.99).toFixed(2),
  };
}
const b = [await readAfterWrite('naive'), await readAfterWrite('causal')];
await admin.query("ALTER SYSTEM SET synchronous_standby_names = 'walreceiver'");
await admin.query('SELECT pg_reload_conf()');
try {
  await sleep(500);
  b.push(await readAfterWrite('remote_apply'));
} finally {
  await admin.query("ALTER SYSTEM RESET synchronous_standby_names");    // never leave the primary waiting on a lab replica
  await admin.query('SELECT pg_reload_conf()');
}
await stop();
console.log('\nB. Write on the primary, read it back at once — 1 000 times, while 8 writers keep the replica busy');
console.table(b);

await replica.end();
await primary.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
