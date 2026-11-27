import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { createHttpApp } from '../../src/adapters/http/app.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { purgeExpiredIdempotencyKeys } from '../../src/adapters/persistence/idempotency.repository.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../support/test-auth.js';

/*
 * Integration test: REAL PostgreSQL (what we own), FAKE product-service (what we don't).
 * Requires a PostgreSQL server; the test creates and drops its own database.
 *   ADMIN_DATABASE_URL=postgresql://postgres@localhost:5432/postgres npm test
 */
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `order_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);

const silentLogger = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silentLogger; } };
const fakeCatalog = {
  async getPricesForSkus(skus) {
    const prices = { 'TSHIRT-RED-M': { name: 'Red T-Shirt (M)', priceMinor: 1999, currency: 'EUR' } };
    return new Map(skus.filter((s) => prices[s]).map((s) => [s, prices[s]]));
  },
};

const body = (overrides = {}) => ({
  currency: 'EUR',
  items: [{ sku: 'TSHIRT-RED-M', quantity: 2 }],
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
  paymentToken: 'tok_visa',
  ...overrides,
});

let admin;
let container;
let app;
let auth;

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silentLogger);

  auth = await createTestAuth();
  const config = loadConfig({
    NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL, PRODUCT_SERVICE_URL: 'http://unused.local',
    JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0',
  });
  container = buildContainer(config, { logger: silentLogger, catalog: fakeCatalog, jwks: auth.jwks });
  app = createHttpApp(container);
});

beforeEach(async () => {
  await container.pool.query('TRUNCATE order_timeline, checkout_sagas, processed_messages, outbox, idempotency_keys, order_lines, orders');
});

afterAll(async () => {
  await container.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

const as = async (sub, roles) => `Bearer ${await auth.token({ sub, roles })}`;
const post = async (sub, payload, key = randomUUID()) =>
  request(app).post('/orders').set('authorization', await as(sub)).set('idempotency-key', key).send(payload);

describe('order-service API', () => {
  it('rejects missing, forged and wrong-issuer tokens with 401 problem+json', async () => {
    const none = await request(app).post('/orders').send(body());
    expect(none.status).toBe(401);
    expect(none.headers['content-type']).toMatch(/application\/problem\+json/);

    const forged = await auth.token({ sub: 'usr_1', key: auth.otherPrivateKey });
    expect((await request(app).get('/orders').set('authorization', `Bearer ${forged}`)).status).toBe(401);

    const wrongIssuer = await auth.token({ sub: 'usr_1', issuer: 'https://evil.example' });
    expect((await request(app).get('/orders').set('authorization', `Bearer ${wrongIssuer}`)).status).toBe(401);
  });

  it('requires the customer role to place orders', async () => {
    const res = await request(app).post('/orders')
      .set('authorization', await as('ops_1', ['ops'])).set('idempotency-key', randomUUID()).send(body());
    expect(res.status).toBe(403);
  });

  it('requires a UUID Idempotency-Key and a strictly valid body', async () => {
    const noKey = await request(app).post('/orders').set('authorization', await as('usr_1')).send(body());
    expect(noKey.status).toBe(400);
    const extraField = await post('usr_1', { ...body(), customerId: 'someone-else' });
    expect(extraField.status).toBe(400);
    expect(extraField.body.errors[0].message).toMatch(/unrecognized/i);
  });

  it('accepts an order (202), stores it and writes two outbox messages in the same transaction', async () => {
    const res = await post('usr_1', body());
    expect(res.status).toBe(202);
    expect(res.headers.location).toBe(`/orders/${res.body.id}`);
    expect(res.body).toMatchObject({ status: 'PENDING', totalAmount: 3998 });

    const { rows } = await container.pool.query('SELECT kind, message_type, envelope FROM outbox ORDER BY id');
    expect(rows.map((r) => r.message_type)).toEqual(['OrderCreated', 'ReserveInventory']);
    expect(rows[0].envelope.correlationId).toBe(res.headers['x-correlation-id']);
  });

  it('creates exactly one order for 5 concurrent requests with the same Idempotency-Key', async () => {
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 5 }, () => post('usr_1', body(), key)));
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(4);
    const { rows: [{ count }] } = await container.pool.query('SELECT count(*)::int AS count FROM orders');
    expect(count).toBe(1);
  });

  it('returns 409 when a key is reused with a different body', async () => {
    const key = randomUUID();
    await post('usr_1', body(), key);
    const res = await post('usr_1', body({ items: [{ sku: 'TSHIRT-RED-M', quantity: 5 }] }), key);
    expect(res.status).toBe(409);
    expect(res.body.title).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('an EXPIRED key may be reused: new order; inside the window: 409 (Part 18.2)', async () => {
    const key = randomUUID();
    const first = await post('usr_exp', body(), key);
    await container.pool.query("UPDATE idempotency_keys SET expires_at = now() - interval '1 second' WHERE idempotency_key = $1", [key]);
    const reused = await post('usr_exp', body({ items: [{ sku: 'TSHIRT-RED-M', quantity: 3 }] }), key);
    expect(reused.status).toBe(202);
    expect(reused.headers['idempotent-replayed']).toBeUndefined();
    expect(reused.body.id).not.toBe(first.body.id);
    expect((await post('usr_exp', body(), key)).status).toBe(409);                // the key now belongs to the new order
  });

  it('purges only expired keys (worker job, Part 18.2)', async () => {
    const [k1, k2] = [randomUUID(), randomUUID()];
    await post('usr_p', body(), k1);
    await post('usr_p', body(), k2);
    await container.pool.query("UPDATE idempotency_keys SET expires_at = now() - interval '1 second' WHERE idempotency_key = $1", [k1]);
    expect(await purgeExpiredIdempotencyKeys(container.pool, { now: new Date() })).toBe(1);
    const { rows } = await container.pool.query('SELECT idempotency_key FROM idempotency_keys WHERE customer_id = $1', ['usr_p']);
    expect(rows.map((r) => r.idempotency_key)).toEqual([k2]);
  });

  it('serves the order timeline to its owner (and admins), 404 to everyone else (Part 19)', async () => {
    const res = await post('usr_tl', body());
    const mine = await request(app).get(`/orders/${res.body.id}/timeline`).set('authorization', await as('usr_tl'));
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ orderId: res.body.id, status: 'PENDING', entries: [{ status: 'PENDING', reason: null }] });
    expect((await request(app).get(`/orders/${res.body.id}/timeline`).set('authorization', await as('usr_other'))).status).toBe(404);
    expect((await request(app).get(`/orders/${res.body.id}/timeline`).set('authorization', await as('ops_1', ['admin']))).status).toBe(200);
  });

  it('Part 24 (API3 mass assignment): fields the client must not set are refused, not ignored', async () => {
    for (const extra of [{ status: 'CONFIRMED' }, { customerId: 'usr_victim' }, { totalAmount: 1 }, { items: [{ sku: 'TSHIRT-RED-M', quantity: 1, unitPrice: 1 }] }]) {
      const res = await post('usr_ma', { ...body(), ...extra });
      expect(res.status).toBe(400);
    }
    const ok = await post('usr_ma', body());
    expect(ok.body).toMatchObject({ status: 'PENDING', totalAmount: 3998 });            // price from the catalogue, never the client
    expect(ok.body).not.toHaveProperty('paymentToken');                                 // API3 excessive exposure
  });

  it('maps domain and application errors to 422 with a machine-readable title', async () => {
    const res = await post('usr_1', body({ shippingAddress: { ...body().shippingAddress, postalCode: '1' } }));
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ title: 'INVALID_ADDRESS', field: 'postalCode' });
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  it('hides other customers\' orders (BOLA → 404) but lets admins read them', async () => {
    const created = await post('usr_1', body());
    const other = await request(app).get(`/orders/${created.body.id}`).set('authorization', await as('usr_2'));
    expect(other.status).toBe(404);
    const adminRes = await request(app).get(`/orders/${created.body.id}`).set('authorization', await as('adm_1', ['admin']));
    expect(adminRes.status).toBe(200);
  });

  it('paginates my orders newest-first with an opaque cursor', async () => {
    for (let i = 0; i < 3; i++) await post('usr_1', body());
    await post('usr_2', body());
    const page1 = await request(app).get('/orders?limit=2').set('authorization', await as('usr_1'));
    expect(page1.body.data).toHaveLength(2);
    const page2 = await request(app).get(`/orders?limit=2&cursor=${page1.body.nextCursor}`).set('authorization', await as('usr_1'));
    expect(page2.body.data).toHaveLength(1);
    expect(page2.body.nextCursor).toBeNull();
    const all = [...page1.body.data, ...page2.body.data].map((o) => o.id);
    expect(new Set(all).size).toBe(3);
  });

  it('reports readiness and flips to 503 once shutdown starts', async () => {
    expect((await request(app).get('/health/ready')).status).toBe(200);
    await container.lifecycle.shutdown('test'); // no hooks registered here; just flips the flag
    const ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.checks.shutdown).toBe('in_progress');
    expect((await request(app).get('/health/live')).status).toBe(200); // alive, just not ready
  });
});

describe.runIf(process.env.REDIS_URL)('checkout rate limit per customer (Part 21.4, real Redis)', () => {
  it('the 4th checkout in the window gets 429 + Retry-After; other customers are unaffected; Redis down → fail open', async () => {
    const { createRedis } = await import('@shopflow/cache');
    const config = loadConfig({
      NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL, PRODUCT_SERVICE_URL: 'http://unused.local',
      JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0',
      REDIS_URL: process.env.REDIS_URL, CHECKOUT_RATE_LIMIT: '3',
    });
    const limited = buildContainer(config, { logger: silentLogger, catalog: fakeCatalog, jwks: auth.jwks, pool: container.pool });
    limited.redis.start();
    for (let i = 0; i < 50 && !limited.redis.isReady; i += 1) await new Promise((r) => { setTimeout(r, 20); });
    const limitedApp = createHttpApp(limited);
    const customer = `usr_rl_${process.pid}_${Date.now()}`;
    const send = async (sub) => request(limitedApp).post('/orders').set('authorization', await as(sub)).set('idempotency-key', randomUUID()).send(body());
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await send(customer)).status);
    expect(statuses).toEqual([202, 202, 202, 429]);
    const blocked = await send(customer);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.body).toMatchObject({ title: 'TOO_MANY_REQUESTS' });
    expect((await send(`${customer}_other`)).status).toBe(202);
    await limited.redis.stop();

    const dead = createRedis({ url: 'redis://127.0.0.1:1', logger: silentLogger });
    const openApp = createHttpApp(buildContainer(config, { logger: silentLogger, catalog: fakeCatalog, jwks: auth.jwks, pool: container.pool, redis: dead }));
    const r = await request(openApp).post('/orders').set('authorization', await as(customer)).set('idempotency-key', randomUUID()).send(body());
    expect(r.status).toBe(202);                                                   // Redis unavailable: sales continue
  });
});
