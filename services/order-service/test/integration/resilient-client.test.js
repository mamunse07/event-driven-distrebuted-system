import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { startChaosProxy } from '../../../../tools/chaos-proxy.js';
import { createResilientClient, deadline, TIMEOUT_HEADER } from '@shopflow/resilience';
import { requestContext } from '@shopflow/service-kit';
import { createHttpCatalogClient } from '../../src/adapters/catalog/http-catalog-client.js';
import { errorHandler } from '../../src/adapters/http/middleware/error-handler.js';

/*
 * Real HTTP, real sockets: a fake product-service behind a chaos proxy.
 * Nothing about time or the network is mocked — that is the point of these tests.
 */
let upstream;
let proxy;
const ctx = { requestId: 'req-7', correlationId: 'corr-7' };

beforeAll(async () => {
  const app = express();
  const prices = (req, res) => {
    const skus = String(req.query.skus ?? '').split(',').filter(Boolean);
    res.json({ data: skus.map((sku) => ({ sku, name: `Product ${sku}`, priceMinor: 1999, currency: 'EUR' })) });
  };
  app.get('/products', prices);
  app.get('/internal/prices', prices);                      // Part 23: the catalog client's path
  app.post('/echo', express.json(), (req, res) => res.status(201).json(req.body));
  app.get('/missing', (req, res) => res.status(404).json({ title: 'NOT_FOUND' }));
  upstream = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  proxy = await startChaosProxy({ target: `http://localhost:${upstream.address().port}` });
});

afterAll(async () => {
  await proxy.close();
  upstream.closeAllConnections();
  upstream.close();
});

beforeEach(() => proxy.reset());

const client = (options = {}) => createResilientClient({
  name: 'product-service',
  baseUrl: proxy.url,
  timeoutMs: 100,
  deadlineMs: 400,
  maxAttempts: 3,
  baseDelayMs: 10,
  maxDelayMs: 50,
  ...options,
});

async function timed(fn) {
  const start = performance.now();
  try {
    return { value: await fn(), ms: performance.now() - start };
  } catch (error) {
    return { error, ms: performance.now() - start };
  }
}

describe('resilient HTTP client', () => {
  it('forwards correlation headers to the upstream', async () => {
    const c = client();
    const res = await c.request({ path: '/products?skus=A', context: ctx });
    expect(res.body.data[0].sku).toBe('A');
    expect(proxy.stats.lastHeaders).toMatchObject({ 'x-request-id': 'req-7', 'x-correlation-id': 'corr-7' });
    await c.close();
  });

  it('times out a slow upstream within its deadline instead of hanging', async () => {
    proxy.set({ latencyMs: 2_000 });
    const c = client();
    const { error, ms } = await timed(() => c.request({ path: '/products?skus=A' }));
    expect(error).toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
    expect(ms).toBeLessThan(450);                 // deadline 400 ms, not 2 000 ms
    expect(c.stats.attempts).toBeGreaterThanOrEqual(2); // it did retry within the budget
    await c.close();
  });

  it('retries transient 503s on a GET and succeeds', async () => {
    proxy.set({ failFirst: 2 });
    const c = client();
    const res = await c.request({ path: '/products?skus=A' });
    expect(res.status).toBe(200);
    expect(proxy.stats.requests).toBe(3);
    expect(c.stats.retries).toBe(2);
    await c.close();
  });

  it('never retries a POST without an Idempotency-Key — but does with one', async () => {
    const c = client();
    proxy.set({ failFirst: 1 });
    await expect(c.request({ method: 'POST', path: '/echo', json: { a: 1 } })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(proxy.stats.requests).toBe(1);

    proxy.reset();
    proxy.set({ failFirst: 1 });
    const res = await c.request({ method: 'POST', path: '/echo', json: { a: 1 }, headers: { 'Idempotency-Key': 'k-1' } });
    expect(res.status).toBe(201);
    expect(proxy.stats.requests).toBe(2);
    await c.close();
  });

  it('returns 4xx responses as-is: not retried, not a circuit-breaker failure', async () => {
    const c = client({ breaker: { volumeThreshold: 2 } });
    for (let i = 0; i < 5; i++) expect((await c.request({ path: '/missing' })).status).toBe(404);
    expect(proxy.stats.requests).toBe(5);
    expect(c.circuitState).toBe('closed');
    await c.close();
  });

  it('opens the circuit on repeated failures, fails fast, then recovers through half-open', async () => {
    proxy.set({ alwaysFail: true });
    const c = client({ maxAttempts: 1, breaker: { volumeThreshold: 4, resetTimeout: 200 } });
    for (let i = 0; i < 4; i++) await c.request({ path: '/products?skus=A' }).catch(() => {});
    expect(c.circuitState).toBe('open');

    const seen = proxy.stats.requests;
    const { error, ms } = await timed(() => c.request({ path: '/products?skus=A' }));
    expect(error).toMatchObject({ code: 'CIRCUIT_OPEN' });
    expect(ms).toBeLessThan(10);                  // no network call at all
    expect(proxy.stats.requests).toBe(seen);

    proxy.set({ alwaysFail: false });             // upstream heals
    await new Promise((r) => setTimeout(r, 250)); // > resetTimeout → half-open
    expect((await c.request({ path: '/products?skus=A' })).status).toBe(200);
    expect(c.circuitState).toBe('closed');
    await c.close();
  });

  it('caps concurrency with a bulkhead and sheds the overflow immediately', async () => {
    proxy.set({ latencyMs: 150 });
    const c = client({ timeoutMs: 1_000, deadlineMs: 2_000, maxConcurrent: 2, maxQueue: 2 });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => c.request({ path: '/products?skus=A' })));
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(6);
    expect(rejected.every((r) => r.reason.code === 'BULKHEAD_FULL')).toBe(true);
    expect(proxy.stats.maxInFlight).toBeLessThanOrEqual(2);
    expect(c.circuitState).toBe('closed');        // our own overload must not open the circuit
    await c.close();
  });

  it('surfaces upstream failures to our clients as 503 problem+json with Retry-After', async () => {
    proxy.set({ latencyMs: 1_000 });
    const catalog = createHttpCatalogClient({ baseUrl: proxy.url, timeoutMs: 100, deadlineMs: 250, maxAttempts: 2 });
    const app = express();
    app.get('/checkout-price', async (req, res) => res.json([...(await catalog.getPricesForSkus(['A'], ctx))]));
    app.use(errorHandler());
    const res = await request(app).get('/checkout-price');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('2');
    expect(res.body.title).toBe('UPSTREAM_TIMEOUT');
    await catalog.close();
  });

  it('Part 25.6: the time the gateway gave us reaches product-service — reduced, never our own default', async () => {
    const catalog = createHttpCatalogClient({ baseUrl: proxy.url, timeoutMs: 1_000, deadlineMs: 2_000, maxAttempts: 2 });
    const quiet = { child: () => quiet, info() {}, warn() {}, error() {}, debug() {} };
    const app = express();
    app.use(requestContext({ logger: quiet }));
    app.use(deadline({ defaultMs: 5_000 }));
    app.get('/checkout-price', async (req, res) => res.json([...(await catalog.getPricesForSkus(['A'], req.context))]));
    app.use(errorHandler());

    expect((await request(app).get('/checkout-price').set(TIMEOUT_HEADER, '400')).status).toBe(200);
    const forwarded = Number(proxy.stats.lastHeaders[TIMEOUT_HEADER]);
    expect(forwarded).toBeGreaterThan(300);
    expect(forwarded).toBeLessThanOrEqual(400);                     // not timeoutMs (1 000)

    proxy.reset();
    proxy.set({ latencyMs: 1_000 });
    const slow = await request(app).get('/checkout-price').set(TIMEOUT_HEADER, '150');
    expect(slow.status).toBe(503);                                   // timed out inside OUR budget…
    expect(proxy.stats.requests).toBe(1);                            // …with no time left for a retry
    await catalog.close();
  });
});

