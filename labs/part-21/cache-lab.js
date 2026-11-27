#!/usr/bin/env node
/**
 * Part 21.1–21.2 lab — when does a Redis cache pay, and how does it go stale?
 *
 *   A. LATENCY: one product by primary key (PostgreSQL, same host) vs Redis GET; and a product page
 *      that needs real work (product + 20 latest reviews' average + stock over 4 variants: ~joins).
 *   B. DATABASE LOAD: 20 000 page views over 10 000 products, Zipf-like popularity (a few hot products).
 *      TTL 60 s: how many reach the database, cache-aside vs none?
 *   C. STALENESS UNDER CONCURRENT WRITES: 8 readers and 1 writer on 5 hot products for 3 s; a slow source
 *      (10–30 ms per load) and a short TTL, so misses and writes overlap often.
 *      Three invalidation strategies; how many reads return a version older than one already committed?
 *        1. delete on write            (classic cache-aside)
 *        2. set on write (no version)  (write-through, last writer wins)
 *        3. set on write with version compare-and-set  (@shopflow/cache — ShopFlow's choice)
 *
 *   REDIS_URL=redis://127.0.0.1:6379 ADMIN_DATABASE_URL=… node labs/part-21/cache-lab.js
 */
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis, createCache } from '@shopflow/cache';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `cache_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 20 });
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const redis = createRedis({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', logger: quiet });
redis.start();
for (let i = 0; i < 100 && !redis.isReady; i += 1) await sleep(20);
await redis.client.flushDb();
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const r2 = (x) => +x.toFixed(2);
async function timed(n, fn) { const t = []; for (let i = 0; i < n; i += 1) { const s = performance.now(); await fn(i); t.push(performance.now() - s); } return t; }

await pool.query(`
  CREATE TABLE products (id TEXT PRIMARY KEY, doc JSONB NOT NULL, version INT NOT NULL DEFAULT 1);
  CREATE TABLE reviews (product_id TEXT, rating INT, created_at TIMESTAMPTZ);
  CREATE TABLE stock (sku TEXT PRIMARY KEY, product_id TEXT, available INT);
  INSERT INTO products SELECT 'p' || g, jsonb_build_object('name', 'Product ' || g, 'priceMinor', 500 + g % 5000), 1 FROM generate_series(1, 10000) g;
  INSERT INTO reviews SELECT 'p' || (1 + g % 10000), 1 + g % 5, now() - (g % 1000) * interval '1 hour' FROM generate_series(1, 500000) g;
  CREATE INDEX ON reviews (product_id, created_at DESC);
  INSERT INTO stock SELECT 'p' || g || '-' || v, 'p' || g, g % 7 FROM generate_series(1, 10000) g, generate_series(1, 4) v;
  CREATE INDEX ON stock (product_id);
  ANALYZE;`);

const byId = async (id) => (await pool.query('SELECT doc, version FROM products WHERE id = $1', [id])).rows[0];
const page = async (id) => (await pool.query(`
  SELECT p.doc, p.version,
         (SELECT avg(rating)::float FROM (SELECT rating FROM reviews WHERE product_id = p.id ORDER BY created_at DESC LIMIT 20) r) AS rating,
         (SELECT jsonb_object_agg(sku, available) FROM stock WHERE product_id = p.id) AS stock,
         (SELECT count(*) FROM reviews WHERE product_id = p.id) AS review_count
    FROM products p WHERE p.id = $1`, [id])).rows[0];

// ---------------------------------------------------------------- A. latency
const ids = (i) => `p${1 + ((i * 7919) % 10000)}`;
const cacheA = createCache({ redis, namespace: 'lab:a', logger: quiet, timeoutMs: 500 });
for (let i = 0; i < 200; i += 1) { await cacheA.put(ids(i), await page(ids(i)), 1); }
const pgPk = await timed(1000, (i) => byId(ids(i % 200)));
const pgPage = await timed(1000, (i) => page(ids(i % 200)));
const redisGet = await timed(1000, (i) => cacheA.getOrLoad(ids(i % 200), () => page(ids(i % 200))));
console.log('A. One read, same host (1 000 runs each)');
console.table([
  { read: 'PostgreSQL: product by primary key', 'p50 ms': r2(pct(pgPk, 0.5)), 'p99 ms': r2(pct(pgPk, 0.99)) },
  { read: 'PostgreSQL: product page (reviews avg + count, stock)', 'p50 ms': r2(pct(pgPage, 0.5)), 'p99 ms': r2(pct(pgPage, 0.99)) },
  { read: 'Redis: cached product page (hit)', 'p50 ms': r2(pct(redisGet, 0.5)), 'p99 ms': r2(pct(redisGet, 0.99)) },
]);

// ---------------------------------------------------------------- B. load
// Zipf-like: product rank r is picked with probability ∝ 1 / r
const N = 10_000;
const H = Array.from({ length: N }, (_, r) => 1 / (r + 1)).reduce((a, b) => a + b, 0);
function zipf() { let u = Math.random() * H; for (let r = 0; r < N; r += 1) { u -= 1 / (r + 1); if (u <= 0) return `p${r + 1}`; } return `p${N}`; }
const views = Array.from({ length: 20_000 }, zipf);
let dbQueries = 0;
const counted = (id) => { dbQueries += 1; return page(id); };
const cacheB = createCache({ redis, namespace: 'lab:b', logger: quiet, ttlMs: 60_000, timeoutMs: 500 });
let t0 = performance.now();
for (const id of views) await cacheB.getOrLoad(id, () => counted(id), { versionOf: (p) => p.version });
const withCacheMs = performance.now() - t0;
const withCache = dbQueries;
t0 = performance.now();
for (const id of views) await page(id);
const noCacheMs = performance.now() - t0;
const distinct = new Set(views).size;
console.log('\nB. 20 000 page views, Zipf popularity over 10 000 products (TTL 60 s)');
console.table([
  { setup: 'no cache', 'database queries': 20_000, 'total ms (sequential)': Math.round(noCacheMs) },
  { setup: 'cache-aside', 'database queries': withCache, 'total ms (sequential)': Math.round(withCacheMs), 'hit ratio': `${(100 * (1 - withCache / 20_000)).toFixed(1)} %` },
]);
console.log(`   distinct products viewed: ${distinct} — every first view is a miss; the top 100 products got ${views.filter((v) => Number(v.slice(1)) <= 100).length} views`);

// ---------------------------------------------------------------- C. staleness
// TTL 300 ms, so entries expire and are reloaded all the time (as with a real TTL at real traffic).
// `committed` holds the newest version per product, updated by the writer right after its COMMIT.
// A STALE READ = the cache answered with a version older than one already committed.
async function staleness(strategy) {
  const ns = `lab:c:${strategy}:${Math.random()}`;
  const TTL = 300;
  const cache = createCache({ redis, namespace: ns, logger: quiet, ttlMs: TTL, staleMs: 0, jitter: 0, timeoutMs: 500 });
  const hot = Array.from({ length: 5 }, (_, i) => `p${i + 1}`);
  const committed = new Map((await pool.query('SELECT id, version FROM products WHERE id = ANY($1)', [hot])).rows.map((r) => [r.id, r.version]));
  let running = true;
  let reads = 0;
  let staleReads = 0;
  let writes = 0;
  let racedSets = 0;
  const load = async (id) => { const row = await byId(id); await sleep(10 + Math.random() * 20); return row; };   // a slow source: 10–30 ms after the read
  const plainGet = async (id) => {
    const raw = await redis.client.get(`${ns}:${id}`);
    if (raw) return JSON.parse(raw).v;
    const row = await load(id);
    await redis.client.set(`${ns}:${id}`, JSON.stringify({ v: row }), { expiration: { type: 'PX', value: TTL } });
    if (committed.get(id) > row.version) racedSets += 1;      // a newer version was committed while we loaded
    return row;
  };
  const readers = Array.from({ length: 8 }, async () => {
    while (running) {
      const id = hot[Math.floor(Math.random() * hot.length)];
      const known = committed.get(id);                        // committed BEFORE this read started
      const row = strategy === 'versioned'
        ? await cache.getOrLoad(id, () => load(id), { versionOf: (r) => r.version })
        : await plainGet(id);
      reads += 1;
      if (row.version < known) staleReads += 1;
    }
  });
  const writer = (async () => {
    while (running) {
      const id = hot[Math.floor(Math.random() * hot.length)];
      const { rows: [row] } = await pool.query('UPDATE products SET version = version + 1 WHERE id = $1 RETURNING doc, version', [id]);
      committed.set(id, row.version);
      writes += 1;
      if (strategy === 'delete') await redis.client.del(`${ns}:${id}`);
      else if (strategy === 'set') await redis.client.set(`${ns}:${id}`, JSON.stringify({ v: row }), { expiration: { type: 'PX', value: TTL } });
      else await cache.put(id, row, row.version);
      await sleep(20);
    }
  })();
  await sleep(3_000);
  running = false;
  await Promise.all([...readers, writer]);
  return { reads, staleReads, writes, racedSets, rejected: cache.stats().casRejected };
}
const rows = [];
for (const [strategy, label] of [['delete', '1. delete on write'], ['set', '2. set on write, no version'], ['versioned', '3. set on write + version CAS (ShopFlow)']]) {
  const r = await staleness(strategy);
  rows.push({
    strategy: label, writes: r.writes, reads: r.reads, 'old sets after a newer commit': strategy === 'versioned' ? '—' : r.racedSets, 'stale reads': r.staleReads, 'stale %': `${(100 * r.staleReads / r.reads).toFixed(2)} %`,
    'older sets refused': strategy === 'versioned' ? r.rejected : '—',
  });
}
console.log('\nC. 8 readers + 1 writer (every ~20 ms) on 5 hot products for 3 s; loads take 10–30 ms; TTL 300 ms');
console.table(rows);

await redis.client.flushDb();
await redis.stop();
await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
