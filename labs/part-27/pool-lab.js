#!/usr/bin/env node
/**
 * Part 27.2 lab — connections are a budget, and a pooler changes what a "session" is.
 *
 *   A. SCALE-OUT EXHAUSTION. Each API pod has a pg Pool of 10. A checkout-like transaction (INSERT +
 *      UPDATE of a counter row + 2 ms of work) runs from 30 concurrent requests per pod for 5 s.
 *        3 pods → 30 connections;  12 pods (the HPA scaled out under load) → 120 > max_connections 100;
 *        12 pods through PgBouncer (transaction pooling, 20 server connections).
 *   B. THE OUTBOX LEADER BEHIND PgBouncer. Two publishers, 10 trials, 60 rows each, both modes:
 *        session leadership (Part 26)  vs  transaction-scoped leadership (Part 27 default).
 *      Counted: trials where two batches ran AT THE SAME TIME, rows out of order, duplicates, and
 *      advisory locks still held after both publishers stopped.
 *
 * Needs PgBouncer on 127.0.0.1:6432 in transaction mode (default_pool_size 20) in front of PostgreSQL.
 *   node labs/part-27/pool-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOutboxPublisher, OUTBOX_PUBLISHER_DDL } from '@shopflow/messaging';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const BOUNCER = process.env.PGBOUNCER_URL ?? 'postgresql://postgres:postgres@127.0.0.1:6432/postgres';
const DB = `pool_lab_${process.pid}`;
const direct = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const bounced = BOUNCER.replace(/\/[^/]*$/, `/${DB}`);
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : null);

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const setup = new pg.Client({ connectionString: direct });
await setup.connect();
await setup.query('CREATE TABLE orders (id UUID PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE TABLE counters (id INT PRIMARY KEY, n BIGINT NOT NULL); INSERT INTO counters SELECT g, 0 FROM generate_series(1, 100) g');
await setup.query(`CREATE TABLE outbox (id UUID PRIMARY KEY, kind TEXT NOT NULL, destination TEXT NOT NULL, routing_key TEXT NOT NULL,
  message_type TEXT NOT NULL, envelope JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ)`);
await setup.query(OUTBOX_PUBLISHER_DDL);
const maxConnections = Number((await setup.query('SHOW max_connections')).rows[0].max_connections);

// ---------------------------------------------------------------- A. scale-out exhaustion
async function scaleOut({ pods, url }) {
  const pools = Array.from({ length: pods }, () => { const p = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 2_000 }); p.on('error', () => {}); return p; });
  const lat = [];
  const errors = new Map();
  let peak = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const { rows: [r] } = await setup.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [DB]);
      peak = Math.max(peak, r.n);
      await sleep(100);
    }
  })();
  const end = performance.now() + 5_000;
  await Promise.all(pools.flatMap((pool) => Array.from({ length: 30 }, async () => {
    while (performance.now() < end) {
      const t0 = performance.now();
      let c;
      try {
        c = await pool.connect();
        await c.query('BEGIN');
        await c.query('INSERT INTO orders (id) VALUES ($1)', [randomUUID()]);
        await c.query('UPDATE counters SET n = n + 1 WHERE id = $1', [1 + Math.floor(Math.random() * 100)]);
        await sleep(2);
        await c.query('COMMIT');
        lat.push(performance.now() - t0);
      } catch (err) {
        await c?.query('ROLLBACK').catch(() => {});
        const key = /too many clients|remaining connection slots/.test(err.message) ? 'too many clients' : /timeout exceeded when trying to connect/.test(err.message) ? 'pool wait > 2 s' : err.message.slice(0, 40);
        errors.set(key, (errors.get(key) ?? 0) + 1);
        await sleep(50);
      } finally { c?.release(); }
    }
  })));
  sampling = false;
  await sampler;
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
  return {
    setup: `${pods} pods × pool 10${url === bounced ? ' → PgBouncer (20)' : ' direct'}`,
    'client connections wanted': pods * 10,
    'server connections (peak)': peak,
    'committed/s': Math.round(lat.length / 5),
    'p50 ms': Math.round(pct(lat, 0.5) ?? 0),
    'p99 ms': Math.round(pct(lat, 0.99) ?? 0),
    errors: [...errors].map(([k, v]) => `${k} ×${v}`).join(', ') || '—',
  };
}
const a = [];
for (const s of [{ pods: 3, url: direct }, { pods: 12, url: direct }, { pods: 12, url: bounced }]) a.push(await scaleOut(s));
console.log(`A. Checkout-like transactions, 30 concurrent requests per pod, 5 s (max_connections = ${maxConnections})`);
console.table(a);

// ---------------------------------------------------------------- B. the outbox leader behind PgBouncer
async function trial(mode, n) {
  const service = `pool_lab_${mode}_${n}`;
  await setup.query('TRUNCATE outbox');
  for (let i = 0; i < 60; i += 1) {
    await setup.query(`INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope) VALUES ($1, 'event', 't', 'k', 'E', $2)`, [randomUUID(), { i }]);
  }
  const sent = [];
  let inFlight = 0;
  let overlap = false;
  const transport = { event: async (rows) => { inFlight += 1; if (inFlight > 1) overlap = true; await sleep(3); sent.push(...rows.map((r) => r.envelope.i)); inFlight -= 1; } };
  const pools = [0, 1].map(() => { const p = new pg.Pool({ connectionString: bounced, max: 2 }); p.on('error', () => {}); return p; });
  const pubs = pools.map((pool) => createOutboxPublisher({
    pool, service, transports: transport, logger: quiet, batchSize: 7, pollIntervalMs: 20, leaderRetryMs: 20, listen: false, leadership: mode,
  }));
  for (const p of pubs) await p.start();
  for (let i = 0; i < 300; i += 1) {
    if (Number((await setup.query('SELECT count(*) FROM outbox WHERE published_at IS NULL')).rows[0].count) === 0 && sent.length >= 60) break;
    await sleep(20);
  }
  await Promise.race([Promise.all(pubs.map((p) => p.stop())), sleep(3_000)]);
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
  const { rows: [l] } = await setup.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = hashtext($1)::oid", [`outbox:${service}`]);
  let outOfOrder = 0;
  for (let i = 1; i < sent.length; i += 1) if (sent[i] < sent[i - 1]) outOfOrder += 1;
  return { overlap, outOfOrder, duplicates: sent.length - new Set(sent).size, leaked: l.n > 0, complete: new Set(sent).size === 60 };
}
const b = [];
for (const mode of ['session', 'transaction']) {
  const results = [];
  for (let n = 0; n < 10; n += 1) results.push(await trial(mode, n));
  b.push({
    leadership: mode === 'session' ? 'session lock (Part 26)' : 'transaction-scoped (Part 27)',
    'trials with two batches at once': results.filter((r) => r.overlap).length,
    'out-of-order rows': results.reduce((x, r) => x + r.outOfOrder, 0),
    duplicates: results.reduce((x, r) => x + r.duplicates, 0),
    'lock left behind after stop': results.filter((r) => r.leaked).length,
    'all 60 rows published': results.filter((r) => r.complete).length,
  });
}
console.log('\nB. Two outbox publishers through PgBouncer (transaction pooling), 10 trials × 60 rows');
console.table(b);

await setup.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
