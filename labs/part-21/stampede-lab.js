#!/usr/bin/env node
/**
 * Part 21.3 lab — cache stampede on a hot key.
 *
 * A flash-sale product page: 4 API instances (each with its own process memory), 100 concurrent
 * requests per instance (400 in all) arrive just after the cached page has expired. Rebuilding the
 * page takes ~100 ms of database time (pg_sleep(0.1) — a heavy query).
 *
 *   1. naive cache-aside                         every miss queries the database
 *   2. + in-process single-flight                one query per instance
 *   3. + stale-while-revalidate (@shopflow/cache) the stale page is served at once; ONE instance refreshes
 *
 * Measured: database queries, and the latency the 400 requests see.
 *
 *   REDIS_URL=redis://127.0.0.1:6379 ADMIN_DATABASE_URL=… node labs/part-21/stampede-lab.js
 */
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis, createCache } from '@shopflow/cache';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const pool = new pg.Pool({ connectionString: ADMIN_URL, max: 100 });
await Promise.all(Array.from({ length: 100 }, () => pool.query('SELECT 1')));        // warm: 100 real connections
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const redis = createRedis({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', logger: quiet });
redis.start();
for (let i = 0; i < 100 && !redis.isReady; i += 1) await sleep(20);
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

let dbQueries = 0;
let maxConcurrent = 0;
let concurrent = 0;
async function rebuildPage() {
  dbQueries += 1;
  concurrent += 1;
  maxConcurrent = Math.max(maxConcurrent, concurrent);
  try { await pool.query('SELECT pg_sleep(0.1)'); return { name: 'Flash-sale mug', priceMinor: 999, version: 1 }; }
  finally { concurrent -= 1; }
}

function naiveCache(ns) {                                     // GET; on miss: load and SET. Nothing else.
  return {
    async getOrLoad(id, loader) {
      const raw = await redis.client.get(`${ns}:${id}`);
      if (raw) return JSON.parse(raw);
      const v = await loader();
      await redis.client.set(`${ns}:${id}`, JSON.stringify(v), { expiration: { type: 'PX', value: 60_000 } });
      return v;
    },
  };
}

async function scenario(label, makeInstance, prepare) {
  await redis.client.flushDb();
  dbQueries = 0; maxConcurrent = 0;
  const instances = Array.from({ length: 4 }, (_, i) => makeInstance(i));
  await prepare?.(instances);
  dbQueries = 0; maxConcurrent = 0;
  const latencies = [];
  await Promise.all(instances.flatMap((inst) => Array.from({ length: 100 }, async () => {
    const t = performance.now();
    await inst.getOrLoad('prd_flash', rebuildPage, { versionOf: (p) => p.version });
    latencies.push(performance.now() - t);
  })));
  await sleep(300);                                           // let background refreshes finish
  return { strategy: label, 'database queries': dbQueries, 'loads at once (pool max 100)': maxConcurrent,
    'p50 ms': Math.round(pct(latencies, 0.5)), 'p99 ms': Math.round(pct(latencies, 0.99)) };
}

const rows = [];
rows.push(await scenario('1. naive cache-aside', (i) => naiveCache('lab:s1')));
rows.push(await scenario('2. + single-flight per instance', (i) => createCache({ redis, namespace: 'lab:s2', logger: quiet, timeoutMs: 1_000, staleMs: 0 })));
rows.push(await scenario('3. + stale-while-revalidate', (i) => createCache({ redis, namespace: 'lab:s3', logger: quiet, timeoutMs: 1_000, ttlMs: 200, jitter: 0, staleMs: 60_000 }),
  async (instances) => { await instances[0].getOrLoad('prd_flash', rebuildPage, { versionOf: (p) => p.version }); await sleep(250); }));   // cached, then soft-expired

console.log('400 requests (4 instances × 100) for one expired hot key; rebuild = 100 ms of database time');
console.table(rows);

await redis.client.flushDb();
await redis.stop();
await pool.end();
