// Part 36 — the order API's evolution, against REAL PostgreSQL: filters and sorts (36.3), the contract around
// idempotency (36.4), a request-shape deprecation (36.5) and an additive field (36.6).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { createHttpApp } from '../../src/adapters/http/app.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../support/test-auth.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `order_evo_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silentLogger = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silentLogger; } };
const fakeCatalog = { async getPricesForSkus(skus) { return new Map(skus.map((s) => [s, { name: s, priceMinor: 1999, currency: 'EUR' }])); } };
const body = (overrides = {}) => ({
  currency: 'EUR', items: [{ sku: 'TSHIRT-RED-M', quantity: 1 }],
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
  paymentToken: 'tok_visa', ...overrides,
});

let admin; let container; let app; let auth;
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

const as = async (sub) => `Bearer ${await auth.token({ sub, roles: ['customer'] })}`;
const get = async (path, sub = 'usr_1') => request(app).get(path).set('authorization', await as(sub));
async function seed(sub, statuses) {        // orders 1 s apart, oldest first, with the given statuses
  const ids = [];
  for (const [i, status] of statuses.entries()) {
    const r = await request(app).post('/orders').set('authorization', await as(sub)).set('idempotency-key', randomUUID())
      .send(body({ expectedTotalAmount: 1999 }));
    await container.pool.query('UPDATE orders SET status = $2, created_at = $3 WHERE id = $1',
      [r.body.id, status, new Date(Date.UTC(2026, 10, 1, 0, 0, i))]);
    ids.push(r.body.id);
  }
  return ids;
}
async function all(path) {                  // follows nextCursor to the end
  const out = [];
  let next = path;
  while (next) {
    const r = await get(next);
    expect(r.status).toBe(200);
    out.push(...r.body.data.map((o) => o.id));
    next = r.body.nextCursor ? `${path}&cursor=${r.body.nextCursor}` : null;
  }
  return out;
}

describe('36.3 filtering, sorting, cursors', () => {
  it('filters by status and sorts both ways; every page boundary is exact', async () => {
    const S = ['CONFIRMED', 'CANCELLED', 'CONFIRMED', 'PENDING', 'CONFIRMED', 'CANCELLED', 'CONFIRMED'];
    const ids = await seed('usr_1', S);
    const confirmed = ids.filter((_, i) => S[i] === 'CONFIRMED');
    expect(await all('/orders?limit=2')).toEqual([...ids].reverse());
    expect(await all('/orders?limit=2&sort=createdAt')).toEqual(ids);
    expect(await all('/orders?limit=3&status=CONFIRMED')).toEqual([...confirmed].reverse());
    expect(await all('/orders?limit=1&status=CANCELLED&sort=createdAt')).toEqual(ids.filter((_, i) => S[i] === 'CANCELLED'));
  });

  it('a cursor used with another filter or sort is a 400, never a silently wrong page', async () => {
    await seed('usr_1', ['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);
    const first = await get('/orders?limit=1&status=CONFIRMED');
    const mismatch = await get(`/orders?limit=1&status=CANCELLED&cursor=${first.body.nextCursor}`);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body).toMatchObject({ title: 'CURSOR_QUERY_MISMATCH', status: 400 });
    expect((await get(`/orders?limit=1&sort=createdAt&status=CONFIRMED&cursor=${first.body.nextCursor}`)).status).toBe(400);
    expect((await get('/orders?cursor=not-a-cursor')).body.title).toBe('INVALID_CURSOR');
  });

  it('a cursor issued before Part 36 (another format) still continues the default listing', async () => {
    const ids = await seed('usr_1', ['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);
    const { rows: [o] } = await container.pool.query('SELECT created_at FROM orders WHERE id = $1', [ids[2]]);
    const old = Buffer.from(JSON.stringify({ createdAt: o.created_at.toISOString(), id: ids[2] })).toString('base64url');
    const r = await get(`/orders?limit=5&cursor=${old}`);
    expect(r.status).toBe(200);
    expect(r.body.data.map((x) => x.id)).toEqual([ids[1], ids[0]]);
    expect((await get(`/orders?limit=5&status=CONFIRMED&cursor=${old}`)).status).toBe(400);
  });

  it('CURSOR_FORMAT=legacy (the Part 36 default) issues the old format for the default listing only', async () => {
    await seed('usr_1', ['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);
    const plain = JSON.parse(Buffer.from((await get('/orders?limit=1')).body.nextCursor, 'base64url').toString());
    expect(Object.keys(plain).sort()).toEqual(['createdAt', 'id']);                       // readable by a Part 35 pod
    const filtered = JSON.parse(Buffer.from((await get('/orders?limit=1&status=CONFIRMED')).body.nextCursor, 'base64url').toString());
    expect(filtered).toMatchObject({ v: 1, k: expect.any(Array), q: expect.any(String) });  // new query: bound format
  });

  it('refuses a sort or status outside the allow-list', async () => {
    expect((await get('/orders?sort=totalAmount')).status).toBe(400);
    expect((await get('/orders?status=SHIPPED')).status).toBe(400);
  });
});

describe('36.4–36.6 contract details', () => {
  it('accepts the Idempotency-Key as a quoted structured-field string, and as before bare', async () => {
    const key = randomUUID();
    const quoted = await request(app).post('/orders').set('authorization', await as('usr_1')).set('idempotency-key', `"${key}"`).send(body());
    const bare = await request(app).post('/orders').set('authorization', await as('usr_1')).set('idempotency-key', key).send(body());
    expect(quoted.status).toBe(202);
    expect(bare.headers['idempotent-replayed']).toBe('true');               // the same key, written two ways
    expect(bare.body.id).toBe(quoted.body.id);
  });

  it('marks an order without expectedTotalAmount as deprecated usage (RFC 9745 / 8594), and not one with it', async () => {
    const without = await request(app).post('/orders').set('authorization', await as('usr_1')).set('idempotency-key', randomUUID()).send(body());
    expect(without.headers.deprecation).toBe('@1796083200');                  // 2026-12-01
    expect(without.headers.sunset).toBe('Mon, 01 Mar 2027 00:00:00 GMT');
    expect(without.headers.link).toMatch(/rel="deprecation"/);
    const withTotal = await request(app).post('/orders').set('authorization', await as('usr_1')).set('idempotency-key', randomUUID())
      .send(body({ expectedTotalAmount: 1999 }));
    expect(withTotal.headers.deprecation).toBeUndefined();
  });

  it('serves the additive `total` beside the deprecated `totalAmount`, equal', async () => {
    const r = await request(app).post('/orders').set('authorization', await as('usr_1')).set('idempotency-key', randomUUID()).send(body());
    expect(r.body.totalAmount).toBe(1999);
    expect(r.body.total).toEqual({ amountMinor: 1999, currency: 'EUR' });
  });
});
