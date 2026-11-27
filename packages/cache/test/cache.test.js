// Part 21 — @shopflow/cache against a REAL Redis (REDIS_URL). Skipped without one.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis, createCache, createRateLimiter, rateLimit } from '../src/index.js';

const REDIS_URL = process.env.REDIS_URL;
const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe.runIf(REDIS_URL)('cache-aside (real Redis)', () => {
  let redis;
  const ns = `test${process.pid}`;
  beforeAll(async () => {
    redis = createRedis({ url: REDIS_URL, logger: silent });
    redis.start();
    for (let i = 0; i < 50 && !redis.isReady; i += 1) await sleep(20);
  });
  afterAll(async () => { await redis.stop(); });
  beforeEach(async () => {
    const keys = await redis.client.keys(`${ns}*`);
    if (keys.length) await redis.client.del(keys);
  });

  it('loads once, then serves from Redis; 100 concurrent misses on one instance → 1 load (single-flight)', async () => {
    const cache = createCache({ redis, namespace: `${ns}:a`, logger: silent });
    let loads = 0;
    const loader = async () => { loads += 1; await sleep(30); return { id: 'p1', version: 1 }; };
    const results = await Promise.all(Array.from({ length: 100 }, () => cache.getOrLoad('p1', loader, { versionOf: (p) => p.version })));
    expect(loads).toBe(1);
    expect(results.every((r) => r.id === 'p1')).toBe(true);
    await cache.getOrLoad('p1', loader);
    expect(loads).toBe(1);
    expect(cache.stats().hits).toBe(1);
  });

  it('never goes backwards: an older version cannot replace a newer one (stale-set race)', async () => {
    const cache = createCache({ redis, namespace: `${ns}:b`, logger: silent });
    await cache.put('p1', { name: 'new', version: 2 }, 2);                     // writer, after its commit
    await cache.put('p1', { name: 'old', version: 1 }, 1);                     // slow reader that loaded before the write
    expect(await cache.getOrLoad('p1', async () => { throw new Error('not called'); })).toEqual({ name: 'new', version: 2 });
    expect(cache.stats().casRejected).toBe(1);
  });

  it('caches "not found" briefly (negative cache)', async () => {
    const cache = createCache({ redis, namespace: `${ns}:c`, logger: silent, negativeTtlMs: 200, staleMs: 0 });
    let loads = 0;
    const missing = async () => { loads += 1; return null; };
    expect(await cache.getOrLoad('nope', missing)).toBeNull();
    expect(await cache.getOrLoad('nope', missing)).toBeNull();
    expect(loads).toBe(1);
    await sleep(260);
    await cache.getOrLoad('nope', missing);
    expect(loads).toBe(2);
  });

  it('after the soft TTL: serves the stale value at once and refreshes once in the background', async () => {
    const cache = createCache({ redis, namespace: `${ns}:d`, logger: silent, ttlMs: 100, jitter: 0, staleMs: 5_000 });
    let version = 1;
    let loads = 0;
    const loader = async () => { loads += 1; await sleep(50); return { version }; };
    await cache.getOrLoad('p', loader, { versionOf: (p) => p.version });
    version = 2;
    await sleep(120);                                                            // soft TTL passed
    const t = performance.now();
    const served = await Promise.all(Array.from({ length: 20 }, () => cache.getOrLoad('p', loader, { versionOf: (p) => p.version })));
    expect(performance.now() - t).toBeLessThan(40);                              // nobody waited for the 50 ms load
    expect(served.every((p) => p.version === 1)).toBe(true);
    await sleep(100);
    expect(loads).toBe(2);                                                       // exactly one refresh
    expect(await cache.getOrLoad('p', loader)).toEqual({ version: 2 });
  });

  it('Part 25.4 stale-if-error: source down → the old entry is served and flagged; without the option → error', async () => {
    let t = 1_000_000;
    const now = () => t;
    const make = (staleIfErrorMs) => createCache({ redis, namespace: `${ns}:sie${staleIfErrorMs}`, logger: silent, ttlMs: 1_000, staleMs: 1_000, jitter: 0, staleIfErrorMs, now });
    for (const [staleIfErrorMs, expectFallback] of [[60_000, true], [0, false]]) {
      const cache = make(staleIfErrorMs);
      await cache.getOrLoad('p1', async () => ({ name: 'cached', version: 1 }), { versionOf: (p) => p.version });
      t += 5_000;                                                              // past fresh (1 s) AND stale (1 s)
      const down = async () => { throw new Error('MongoServerSelectionError'); };
      let flagged = null;
      const result = cache.getOrLoad('p1', down, { onStaleIfError: (err) => { flagged = err.message; } });
      if (expectFallback) {
        expect(await result).toEqual({ name: 'cached', version: 1 });
        expect(flagged).toBe('MongoServerSelectionError');
        expect(cache.stats().staleIfError).toBe(1);
        expect((await cache.getOrLoad('p1', async () => ({ name: 'fresh', version: 2 }), { versionOf: (p) => p.version })).name).toBe('fresh');   // source back → normal
      } else {
        await expect(result).rejects.toThrow('MongoServerSelectionError');            // the option is off
        expect(flagged).toBeNull();
        await sleep(2_100);                                                         // Redis TTL = ttl + staleMs: gone
        await expect(cache.getOrLoad('p1', down)).rejects.toThrow('MongoServerSelectionError');
      }
    }
  });

  it('fails open: Redis unreachable → the loader answers, quickly', async () => {
    const dead = createRedis({ url: 'redis://127.0.0.1:1', logger: silent });   // nothing listens there
    dead.start();
    const cache = createCache({ redis: dead, namespace: `${ns}:e`, logger: silent });
    const t = performance.now();
    expect(await cache.getOrLoad('p1', async () => ({ ok: true }))).toEqual({ ok: true });
    expect(performance.now() - t).toBeLessThan(200);
    expect(cache.stats().errors).toBeGreaterThan(0);
    await dead.stop();
  });
});

describe.runIf(REDIS_URL)('rate limiter (real Redis)', () => {
  let redis;
  beforeAll(async () => {
    redis = createRedis({ url: REDIS_URL, logger: silent });
    redis.start();
    for (let i = 0; i < 50 && !redis.isReady; i += 1) await sleep(20);
  });
  afterAll(async () => { await redis.stop(); });

  it('50 concurrent requests against a limit of 10 → exactly 10 pass (atomic check + increment)', async () => {
    const limiter = createRateLimiter({ redis, name: `t${process.pid}a`, limit: 10, windowMs: 60_000 });
    const r = await Promise.all(Array.from({ length: 50 }, () => limiter.consume('usr_1')));
    expect(r.filter((x) => x.allowed)).toHaveLength(10);
    expect((await limiter.consume('usr_2')).allowed).toBe(true);                 // per id
  });

  it('sliding window: the previous window still counts, so a boundary burst cannot double the limit', async () => {
    let t = 1_000_000 * 60_000 + 59_000;                                         // 1 s before a window boundary
    const limiter = createRateLimiter({ redis, name: `t${process.pid}b`, limit: 10, windowMs: 60_000, now: () => t });
    for (let i = 0; i < 10; i += 1) await limiter.consume('u');
    t += 2_000;                                                                  // 1 s into the next window
    const after = await Promise.all(Array.from({ length: 10 }, () => limiter.consume('u')));
    expect(after.filter((x) => x.allowed).length).toBeLessThanOrEqual(1);        // fixed window would allow 10
  });

  it('middleware: 429 + Retry-After + RateLimit headers; fail-open when Redis is gone', async () => {
    const limiter = createRateLimiter({ redis, name: `t${process.pid}c`, limit: 2, windowMs: 60_000 });
    const app = express();
    app.post('/orders', rateLimit({ limiter, keyOf: () => 'usr_9', policy: 'checkout' }), (req, res) => res.status(202).end());
    expect((await request(app).post('/orders')).status).toBe(202);
    const second = await request(app).post('/orders');
    expect(second.headers['ratelimit-remaining']).toBe('0');
    const third = await request(app).post('/orders');
    expect(third.status).toBe(429);
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);

    // Part 36.4: the draft-11 fields, named after the policy, beside the deprecated ones; a proper problem body
    expect(second.headers['ratelimit-policy']).toBe('"checkout";q=2;w=60');
    expect(second.headers.ratelimit).toMatch(/^"checkout";r=0;t=\d+$/);
    expect(third.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(third.body).toMatchObject({ type: 'https://shopflow.example/problems/too-many-requests', status: 429, 'violated-policies': ['checkout'] });

    const dead = createRedis({ url: 'redis://127.0.0.1:1', logger: silent });
    const open = createRateLimiter({ redis: dead, name: 'x', limit: 1, windowMs: 1_000 });
    const closed = createRateLimiter({ redis: dead, name: 'x', limit: 1, windowMs: 1_000, failOpen: false });
    expect((await open.consume('u')).allowed).toBe(true);
    expect((await closed.consume('u')).allowed).toBe(false);
    const local = createRateLimiter({ redis: dead, name: 'x', limit: 9, windowMs: 60_000, localLimit: 3 });   // e.g. 3 instances
    const r = [];
    for (let i = 0; i < 5; i += 1) r.push((await local.consume('u')).allowed);
    expect(r).toEqual([true, true, true, false, false]);                          // Redis down → per-instance limit
    await dead.stop();
  });

  it('Part 37: production refuses a plain redis:// URL; rediss:// is accepted', () => {
    expect(() => createRedis({ url: 'redis://cache:6379', logger: silent, requireTls: true })).toThrow(/must be rediss:\/\//);
    expect(() => createRedis({ url: 'rediss://:t@cache:6379', logger: silent, requireTls: true })).not.toThrow();
  });
});
