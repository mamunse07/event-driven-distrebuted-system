// Part 21 — product pages through Redis (cache-aside + write-through with version). Needs REDIS_URL.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis, createCache } from '@shopflow/cache';
import { createProductService } from '../../src/services/product.service.js';
import { createInMemoryCatalog } from '../support/fakes.js';
import request from 'supertest';
import { createHttpApp } from '../../src/app.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../support/test-auth.js';

const REDIS_URL = process.env.REDIS_URL;
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const ctx = { context: { requestId: 'req-1', correlationId: 'corr-1' } };
const mug = (priceMinor = 1299) => ({
  name: 'Blue Mug', categoryPath: ['kitchen', 'mugs'],
  variants: [{ sku: 'MUG-BLUE', label: 'One size', attributes: {}, priceMinor, currency: 'EUR' }],
});

describe.runIf(REDIS_URL)('product-service with a Redis cache', () => {
  let redis;
  let catalog;
  let service;
  let reads;
  let cache;
  beforeAll(async () => {
    redis = createRedis({ url: REDIS_URL, logger: silent });
    redis.start();
    for (let i = 0; i < 50 && !redis.isReady; i += 1) await sleep(20);
  });
  afterAll(async () => { await redis.stop(); });
  beforeEach(async () => {
    catalog = createInMemoryCatalog();
    reads = 0;
    const findById = catalog.deps.products.findById;
    catalog.deps.products.findById = async (id) => { reads += 1; return findById(id); };
    cache = createCache({ redis, namespace: `cache:product:t${process.pid}:${Math.random()}`, logger: silent });
    service = createProductService({ ...catalog.deps, cache });
  });

  it('serves repeated product page reads from Redis', async () => {
    const p = await service.createProduct(mug(), ctx);
    await service.publishProduct(p._id, 1, ctx);
    reads = 0;
    for (let i = 0; i < 5; i += 1) expect((await service.getPublishedProduct(p._id)).variants[0].priceMinor).toBe(1299);
    expect(reads).toBe(0);                                         // publish wrote through; no read reached the database
  });

  it('a price change is visible on the next read (write-through), not after the TTL', async () => {
    const p = await service.createProduct(mug(), ctx);
    await service.publishProduct(p._id, 1, ctx);
    await service.getPublishedProduct(p._id);
    await service.updateProduct(p._id, 2, { variants: mug(999).variants }, ctx);
    expect((await service.getPublishedProduct(p._id)).variants[0].priceMinor).toBe(999);
  });

  it('a slow reader that loaded the OLD version cannot overwrite the new one', async () => {
    const p = await service.createProduct(mug(), ctx);
    await service.publishProduct(p._id, 1, ctx);
    await cache.invalidate(p._id);
    // the reader's database read returns v2, then it stalls before writing to Redis …
    const findById = catalog.deps.products.findById;
    let release;
    catalog.deps.products.findById = async (id) => { const doc = await findById(id); await new Promise((r) => { release = r; }); return doc; };
    const slowRead = service.getPublishedProduct(p._id);
    await sleep(10);
    catalog.deps.products.findById = findById;
    await service.updateProduct(p._id, 2, { variants: mug(999).variants }, ctx);   // … meanwhile v3 is committed and written through
    release();
    expect((await slowRead).version).toBe(2);                      // the slow request itself answers with what it read
    expect((await service.getPublishedProduct(p._id)).variants[0].priceMinor).toBe(999);   // but the cache kept v3
    expect(cache.stats().casRejected).toBe(1);
  });

  it('unknown ids hit the database once per negative TTL, not once per request', async () => {
    for (let i = 0; i < 20; i += 1) await expect(service.getPublishedProduct('prd_nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(reads).toBe(1);
  });

  it('Part 25.4: MongoDB down → the product page is served from the cached copy, marked degraded and not cacheable', async () => {
    let t = 1_000_000;
    const staleCache = createCache({ redis, namespace: `cache:product:sie${process.pid}`, logger: silent, ttlMs: 1_000, staleMs: 1_000, jitter: 0, staleIfErrorMs: 60_000, now: () => t });
    const svc = createProductService({ ...catalog.deps, cache: staleCache });
    const auth = await createTestAuth();
    const quiet = { ...silent, child: () => quiet };
    const app = createHttpApp({ logger: quiet, auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE }, productService: svc, readiness: async () => ({ ready: true, checks: {} }) });
    const p = await svc.createProduct(mug(), ctx);
    await svc.publishProduct(p._id, 1, ctx);
    const healthy = await request(app).get(`/products/${p._id}`);
    expect(healthy.headers['cache-control']).toBe('public, max-age=30');
    expect(healthy.headers['x-shopflow-degraded']).toBeUndefined();

    t += 5_000;                                                              // copy is past fresh + stale
    catalog.deps.products.findById = async () => { throw Object.assign(new Error('connection refused'), { name: 'MongoServerSelectionError' }); };
    const degraded = await request(app).get(`/products/${p._id}`);
    expect(degraded.status).toBe(200);
    expect(degraded.body.variants[0].priceMinor).toBe(1299);
    expect(degraded.headers['x-shopflow-degraded']).toBe('stale-catalog');
    expect(degraded.headers['cache-control']).toBe('no-store');
    const none = await request(app).get('/products/prd_never_cached');                  // nothing to fall back on
    expect(none.status).toBe(503);
    expect(none.body.title).toBe('DATABASE_UNAVAILABLE');
    expect(none.headers['retry-after']).toBe('2');
  });

  it('unpublished products stay invisible, cached or not', async () => {
    const p = await service.createProduct(mug(), ctx);
    await expect(service.getPublishedProduct(p._id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.getPublishedProduct(p._id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
