// Part 36.6 lab — a rolling deployment is a MIXED fleet: for minutes, old and new pods answer the same clients.
// Two order-service apps, the Part 35 code (OLD_ROOT) and this code, on ONE database, behind a round robin —
// what a client sees while the Part 36 release rolls out.
//   node labs/part-36/mixed-fleet.js <old-repo-root>          (labs/part-36/mixed-fleet.sh prepares it)
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import request from 'supertest';

const OLD_ROOT = process.argv[2];
const NEW_ROOT = new URL('../../', import.meta.url).pathname;
const ADMIN = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = 'mixed_fleet_lab';
const DATABASE_URL = ADMIN.replace(/\/[^/]*$/, `/${DB}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };
const catalog = { async getPricesForSkus(skus) { return new Map(skus.map((s) => [s, { name: s, priceMinor: 1999, currency: 'EUR' }])); } };

async function appFrom(root) {
  const svc = join(root, 'services/order-service');
  const { loadConfig } = await import(join(svc, 'src/config.js'));
  const { buildContainer } = await import(join(svc, 'src/container.js'));
  const { createHttpApp } = await import(join(svc, 'src/adapters/http/app.js'));
  const { createTestAuth, ISSUER, AUDIENCE } = await import(join(NEW_ROOT, 'services/order-service/test/support/test-auth.js'));
  return { loadConfig, buildContainer, createHttpApp, createTestAuth, ISSUER, AUDIENCE };
}

const admin = new pg.Client({ connectionString: ADMIN });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
await admin.query(`CREATE DATABASE ${DB}`);
const { migrate } = await import(join(NEW_ROOT, 'services/order-service/src/adapters/persistence/migrate.js'));
await migrate(DATABASE_URL, silent);                        // migrations first, as deploy.sh does (expand)

const oldM = await appFrom(OLD_ROOT);
const newM = await appFrom(NEW_ROOT);
const auth = await newM.createTestAuth();
const env = { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL, PRODUCT_SERVICE_URL: 'http://unused.local',
  JWT_ISSUER: newM.ISSUER, JWT_AUDIENCE: newM.AUDIENCE, JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0' };
const oldC = oldM.buildContainer(oldM.loadConfig(env), { logger: silent, catalog, jwks: auth.jwks });
const newC = newM.buildContainer(newM.loadConfig(env), { logger: silent, catalog, jwks: auth.jwks });
const newV1C = newM.buildContainer(newM.loadConfig({ ...env, CURSOR_FORMAT: 'v1' }), { logger: silent, catalog, jwks: auth.jwks, pool: newC.pool });
const pods = { old: oldM.createHttpApp(oldC), new: newM.createHttpApp(newC), 'new, CURSOR_FORMAT=v1': newM.createHttpApp(newV1C) };
const bearer = `Bearer ${await auth.token({ sub: 'usr_fleet', roles: ['customer'] })}`;
const body = { currency: 'EUR', items: [{ sku: 'MUG', quantity: 1 }], expectedTotalAmount: 1999, paymentToken: 'tok',
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } };
const show = (pod, r, what) => console.log(`  ${pod} pod → ${r.status} ${what}`);

for (let i = 0; i < 6; i += 1) {
  const r = await request(pods[i % 2 ? 'old' : 'new']).post('/orders').set('authorization', bearer).set('idempotency-key', randomUUID()).send(body);
  if (r.status !== 202) throw new Error(`setup: ${r.status} ${JSON.stringify(r.body)}`);
}
await newC.pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE id IN (SELECT id FROM orders ORDER BY created_at LIMIT 2)`);
console.log('6 orders of one customer (2 CANCELLED), placed alternately through both pods\n');

console.log('1. a NEW field in the response (`total`) — the same client, two answers');
for (const pod of ['new', 'old']) {
  const r = await request(pods[pod]).get('/orders?limit=1').set('authorization', bearer);
  show(pod, r, `total: ${JSON.stringify(r.body.data[0].total)}, totalAmount: ${r.body.data[0].totalAmount}`);
}

console.log('\n2. a NEW query parameter (`status=CANCELLED`) — the old pod does not know it, and ignores it');
for (const pod of ['new', 'old']) {
  const r = await request(pods[pod]).get('/orders?status=CANCELLED').set('authorization', bearer);
  show(pod, r, `${r.body.data.length} orders, statuses ${[...new Set(r.body.data.map((o) => o.status))].join(', ')}`);
}

console.log('\n3. the quoted Idempotency-Key (a request-side widening in Part 36)');
for (const pod of ['new', 'old']) {
  const r = await request(pods[pod]).post('/orders').set('authorization', bearer).set('idempotency-key', `"${randomUUID()}"`).send(body);
  show(pod, r, r.status === 202 ? 'accepted' : `${r.body.title}: ${r.body.detail}`);
}

console.log('\n4. cursors across pods: page 1 from one pod, page 2 from another');
for (const [from, to] of [['new', 'old'], ['old', 'new'], ['new, CURSOR_FORMAT=v1', 'old']]) {
  const p1 = await request(pods[from]).get('/orders?limit=2').set('authorization', bearer);
  const p2 = await request(pods[to]).get(`/orders?limit=2&cursor=${p1.body.nextCursor}`).set('authorization', bearer);
  console.log(`  cursor from the ${from} pod → ${to} pod: ${p2.status} ${p2.status === 200 ? `${p2.body.data.length} orders, the next ones` : p2.body.title}`);
}

await oldC.pool.end();
await newC.pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
