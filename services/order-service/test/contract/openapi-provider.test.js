// Part 36.1 — provider verification of the HTTP contract: every answer of the REAL app (real PostgreSQL,
// real Redis for the checkout limit) is checked against docs/api/order-service.openapi.yaml, and every
// documented (operation, status) must have been exercised. The spec cannot drift from the code unnoticed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { loadOpenApiContract } from '@shopflow/contracts';
import { createRedis } from '@shopflow/cache';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { createHttpApp } from '../../src/adapters/http/app.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { DEPRECATIONS } from '../../src/adapters/http/deprecations.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../support/test-auth.js';

const SPEC = new URL('../../../../docs/api/order-service.openapi.yaml', import.meta.url).pathname;
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const REDIS_URL = process.env.REDIS_URL;
const DB_NAME = `order_oas_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };
const prices = { 'TSHIRT-RED-M': { name: 'Red T-Shirt (M)', priceMinor: 1999, currency: 'EUR' } };
const catalog = { async getPricesForSkus(skus) { return new Map(skus.filter((s) => prices[s]).map((s) => [s, prices[s]])); } };
const brokenCatalog = { async getPricesForSkus() { const { UpstreamError } = await import('@shopflow/resilience'); throw new UpstreamError('UPSTREAM_UNAVAILABLE', 'product-service is unavailable'); } };
const body = (o = {}) => ({
  currency: 'EUR', items: [{ sku: 'TSHIRT-RED-M', quantity: 1 }], expectedTotalAmount: 1999,
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', line2: null, postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
  paymentToken: 'tok_visa', ...o,
});

const contract = loadOpenApiContract(SPEC);
let admin; let app; let brokenApp; let containers = []; let auth; let redis;
beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  auth = await createTestAuth();
  const config = loadConfig({
    NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL, PRODUCT_SERVICE_URL: 'http://unused.local', CHECKOUT_RATE_LIMIT: '3',
    JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0',
  });
  redis = REDIS_URL ? createRedis({ url: REDIS_URL, logger: silent, name: 'oas-test' }) : null;
  await redis?.start();
  const c1 = buildContainer(config, { logger: silent, catalog, jwks: auth.jwks, redis });
  const c2 = buildContainer(config, { logger: silent, catalog: brokenCatalog, jwks: auth.jwks, pool: c1.pool });
  containers = [c1];
  app = createHttpApp(c1);
  brokenApp = createHttpApp(c2);
});
afterAll(async () => {
  for (const c of containers) await c.pool.end();
  await redis?.client.flushDb();
  await redis?.stop();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

const as = async (sub, roles = ['customer']) => `Bearer ${await auth.token({ sub, roles })}`;
const checked = (res) => { contract.check(res); return res; };
const place = async (sub, payload = body(), key = randomUUID(), target = app) => checked(await request(target).post('/orders')
  .set('authorization', await as(sub)).set('idempotency-key', key).send(payload));

describe('order-service answers what its OpenAPI document says', () => {
  it('POST /orders: 202, replay, 400, 401, 409, 422, 503', async () => {
    const key = randomUUID();                       // (the checkout limit is 3 per customer: spread over customers)
    expect((await place('usr_oas_1', body(), key)).status).toBe(202);
    expect((await place('usr_oas_1', body(), key)).headers['idempotent-replayed']).toBe('true');
    expect((await place('usr_oas_1', body({ expectedTotalAmount: 1 }), key)).status).toBe(409);       // same key, other body
    expect((await place('usr_oas_1b', body(), 'not-a-uuid')).status).toBe(400);
    expect((await place('usr_oas_1b', body({ items: [] }))).status).toBe(400);
    expect(checked(await request(app).post('/orders').send(body())).status).toBe(401);
    expect(checked(await request(app).post('/orders').set('authorization', await as('ops_1', ['ops'])).set('idempotency-key', randomUUID()).send(body())).status).toBe(403);
    expect((await place('usr_oas_1c', body({ expectedTotalAmount: 1 }))).status).toBe(422);            // PRICE_CHANGED
    expect((await place('usr_oas_1c', body({ items: [{ sku: 'NOPE', quantity: 1 }] }))).status).toBe(422);
    expect((await place('usr_oas_1d', body(), randomUUID(), brokenApp)).status).toBe(503);
  });

  it.skipIf(!REDIS_URL)('POST /orders: 429 with Retry-After and the RateLimit fields', async () => {
    let last;
    for (let i = 0; i < 4; i += 1) last = await place('usr_oas_limited');
    expect(last.status).toBe(429);
    expect(last.headers['ratelimit-policy']).toBe('"checkout";q=3;w=600');
    expect(last.body['violated-policies']).toEqual(['checkout']);
  });

  it('GET /orders (+ filters, cursors), GET /orders/{id}, GET /orders/{id}/timeline', async () => {
    const placed = await place('usr_oas_2');
    await place('usr_oas_2');
    const list = checked(await request(app).get('/orders?limit=1&sort=-createdAt').set('authorization', await as('usr_oas_2')));
    expect(list.body.nextCursor).toBeTruthy();
    checked(await request(app).get(`/orders?limit=1&cursor=${list.body.nextCursor}`).set('authorization', await as('usr_oas_2')));
    expect(checked(await request(app).get('/orders?status=SHIPPED').set('authorization', await as('usr_oas_2'))).status).toBe(400);
    expect(checked(await request(app).get('/orders')).status).toBe(401);
    checked(await request(app).get(`/orders/${placed.body.id}`).set('authorization', await as('usr_oas_2')));
    expect(checked(await request(app).get(`/orders/${placed.body.id}`).set('authorization', await as('usr_other'))).status).toBe(404);
    expect(checked(await request(app).get(`/orders/${placed.body.id}`)).status).toBe(401);
    checked(await request(app).get(`/orders/${placed.body.id}/timeline`).set('authorization', await as('usr_oas_2')));
    expect(checked(await request(app).get(`/orders/${placed.body.id}/timeline`).set('authorization', await as('usr_other'))).status).toBe(404);
    expect(checked(await request(app).get(`/orders/${placed.body.id}/timeline`)).status).toBe(401);
  });

  it('every documented operation and status was exercised', () => {
    expect(contract.uncovered({ ignore: REDIS_URL ? [] : ['post /orders 429'] })).toEqual([]);
  });

  it('the deprecations in the code are the deprecations in the document', () => {
    const documented = contract.spec.paths['/orders'].post['x-shopflow-deprecations'] ?? [];
    expect(documented.map((d) => ({ feature: d.feature, since: new Date(d.since).toISOString(), sunset: new Date(d.sunset).toISOString(), doc: d.doc })))
      .toEqual(Object.entries(DEPRECATIONS).map(([feature, d]) => ({ feature, since: d.since.toISOString(), sunset: d.sunset.toISOString(), doc: d.doc })));
  });
});
