#!/usr/bin/env node
/**
 * Part 17.3 lab — how fast does a committed outbox row leave, and how much can one publisher drain?
 *
 *   1. LATENCY (commit → transport called), 150 single-row transactions at random 0–40 ms gaps:
 *        polling every 1 000 ms · polling every 100 ms · LISTEN/NOTIFY + 1 000 ms safety poll
 *   2. THROUGHPUT of one leader draining a 20 000-row backlog, by batch size. The transport is a
 *      no-op, so this is the DATABASE side only (select + mark published); a real broker adds its
 *      own time per batch (Kafka: one request per batch; RabbitMQ: one confirm per message).
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-17/outbox-latency-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOutboxPublisher, OUTBOX_PUBLISHER_DDL } from '@shopflow/messaging';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `outbox_latency_lab_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 10 });
await pool.query(`CREATE TABLE outbox (
  id UUID PRIMARY KEY, kind TEXT NOT NULL, destination TEXT NOT NULL, routing_key TEXT NOT NULL,
  message_type TEXT NOT NULL, envelope JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ);`);
await pool.query(OUTBOX_PUBLISHER_DDL);
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

// ---------------------------------------------------------------- 1. latency
const latencyRows = [];
for (const [label, opts] of [
  ['poll every 1 000 ms', { pollIntervalMs: 1_000, listen: false }],
  ['poll every 100 ms', { pollIntervalMs: 100, listen: false }],
  ['LISTEN/NOTIFY + 1 000 ms poll', { pollIntervalMs: 1_000, listen: true }],
]) {
  await pool.query('TRUNCATE outbox');
  const committedAt = new Map();
  const latencies = [];
  const publisher = createOutboxPublisher({
    pool, service: 'lab', logger: quiet, ...opts,
    transports: { event: async (rows) => { const now = performance.now(); for (const r of rows) latencies.push(now - committedAt.get(r.id)); } },
  });
  await publisher.start();
  await sleep(200);
  for (let i = 0; i < 150; i += 1) {
    const id = randomUUID();
    committedAt.set(id, performance.now());                // includes the INSERT's own round trip (~1 ms)
    await pool.query("INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope) VALUES ($1, 'event', 't', 'k', 'E', '{}')", [id]);
    await sleep(Math.random() * 40);
  }
  while (latencies.length < 150) await sleep(10);
  await publisher.stop();
  latencyRows.push({
    mode: label, 'p50 ms': Math.round(pct(latencies, 0.5)), 'p99 ms': Math.round(pct(latencies, 0.99)), 'max ms': Math.round(Math.max(...latencies)),
    'batch transactions (incl. empty)': publisher.stats.batches,
  });
}
console.log('\n1. INSERT (autocommit) → handed to the transport (150 rows, one per transaction, 0–40 ms apart)');
console.table(latencyRows);

// ---------------------------------------------------------------- 2. throughput
const BACKLOG = 20_000;
const tpRows = [];
for (const batchSize of [1, 50, 200, 1_000]) {
  await pool.query('TRUNCATE outbox');
  await pool.query(`INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope)
                    SELECT gen_random_uuid(), 'event', 't', 'k' || (g % 100), 'E', '{}' FROM generate_series(1, $1) g`, [batchSize === 1 ? 2_000 : BACKLOG]);
  const total = batchSize === 1 ? 2_000 : BACKLOG;
  let sent = 0;
  const publisher = createOutboxPublisher({ pool, service: 'lab', logger: quiet, batchSize, listen: false, pollIntervalMs: 1_000, transports: { event: async (rows) => { sent += rows.length; } } });
  const t = performance.now();
  await publisher.start();
  while (sent < total) await sleep(5);
  const ms = performance.now() - t;
  await publisher.stop();
  tpRows.push({ 'batch size': batchSize, rows: total, seconds: +(ms / 1000).toFixed(2), 'rows/s': Math.round(total / (ms / 1000)) });
}
console.log(`\n2. One leader draining a backlog (no-op transport: database side only)`);
console.table(tpRows);

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
