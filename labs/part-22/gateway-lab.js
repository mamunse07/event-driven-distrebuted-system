#!/usr/bin/env node
/**
 * Part 22 lab — what the gateway costs, and what it protects.
 *
 *   A. COST PER HOP. 3 000 GET requests (one at a time) to a real ShopFlow API — search-service's app
 *      with an in-memory read model — directly, and through the api-gateway: proxy only; + JWT
 *      verification; + Redis rate limit (the full edge pipeline).
 *   B. WHAT NEVER REACHES A SERVICE. 3 000 each of: scanner paths, forged tokens, a customer token on
 *      an admin route, an anonymous flood. How many reach a service, and what does the edge answer cost?
 *
 *   REDIS_URL=redis://127.0.0.1:6379 node labs/part-22/gateway-lab.js
 */
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createEvent } from '@shopflow/messaging';
import { createRedis, createRateLimiter } from '@shopflow/cache';
import { createInMemorySearchStore } from '../../services/search-service/src/adapters/store/in-memory-store.js';
import { makeSearchIndexer } from '../../services/search-service/src/application/search-indexer.js';
import { makeSearchProducts } from '../../services/search-service/src/application/search-products.js';
import { createHttpApp as createSearchApp } from '../../services/search-service/src/adapters/http/app.js';
import { loadConfig } from '../../services/api-gateway/src/config.js';
import { shopflowRoutes } from '../../services/api-gateway/src/routes.js';
import { createProxies } from '../../services/api-gateway/src/proxy.js';
import { createGatewayApp } from '../../services/api-gateway/src/app.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../../services/api-gateway/test/test-auth.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {}, fatal() {}, child() { return quiet; } };
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
const storefrontClient = new http.Agent({ keepAlive: true, maxSockets: 50 });
function get(url, headers = {}, agent = storefrontClient) {
  return new Promise((resolve, reject) => {
    const t = performance.now();
    http.get(url, { agent, headers }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, ms: performance.now() - t })); }).on('error', reject);
  });
}
async function load(n, concurrency, fn) {
  const times = [];
  let i = 0;
  const statuses = {};
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < n) { i += 1; const r = await fn(); times.push(r.ms); statuses[r.status] = (statuses[r.status] ?? 0) + 1; }
  }));
  return { times, statuses };
}

// ---------------------------------------------------------------- upstreams
const store = createInMemorySearchStore();
const index = makeSearchIndexer({ store, logger: quiet });
for (let p = 0; p < 500; p += 1) {
  await index(createEvent({ id: randomUUID(), type: 'ProductCreated', occurredAt: new Date().toISOString(), producer: 'product-service', correlationId: 'c', aggregateType: 'Product', aggregateId: `p${p}`,
    payload: { productId: `p${p}`, name: `Mug ${p}`, categoryPath: ['kitchen', 'mugs'], published: true, version: 1, variants: [{ sku: `p${p}-0`, label: 'one', priceMinor: 500 + p, currency: 'EUR' }] } }));
}
const search = await listen(createSearchApp({ logger: quiet, searchProducts: makeSearchProducts({ store }), readiness: async () => true }));
const product = await listen((req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"id":"prd_1","name":"Mug"}'); });
const inventory = await listen((req, res) => { res.end('{}'); });
const dead = 'http://127.0.0.1:1';

const auth = await createTestAuth();
const config = loadConfig({
  NODE_ENV: 'test', AUTH_SERVICE_URL: dead, PRODUCT_SERVICE_URL: dead, SEARCH_SERVICE_URL: dead, ORDER_SERVICE_URL: dead, INVENTORY_SERVICE_URL: dead, PAYMENT_SERVICE_URL: dead,
  JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, JWKS_URL: 'http://x.local/jwks', TRUST_PROXY_HOPS: '0', UPSTREAM_TIMEOUT_MS: '10000',
});
const redis = createRedis({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', logger: quiet });
redis.start();
for (let i = 0; i < 100 && !redis.isReady; i += 1) await sleep(20);
const noRedis = { client: { eval: async () => { throw new Error('off'); } } };
const limiters = (r) => ({
  userLimiter: createRateLimiter({ redis: r, name: `lab22u${Math.random()}`, limit: 1e9, windowMs: 60_000, localLimit: 1e9 }),
  anonymousLimiter: createRateLimiter({ redis: r, name: `lab22a${Math.random()}`, limit: 1e9, windowMs: 60_000, localLimit: 1e9 }),
});
async function gateway({ upstreams, withRedis = false }) {
  const routes = shopflowRoutes(config);
  const proxies = createProxies({ routes, upstreams, defaultTimeoutMs: 10_000, maxSocketsPerUpstream: 100, logger: quiet });
  const app = createGatewayApp({ logger: quiet, routes, proxies, config, auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE }, limiters: limiters(withRedis ? redis : noRedis) });
  return listen(app);
}

// ---------------------------------------------------------------- A. cost per hop
const upstreamsA = { auth: dead, product: urlOf(product), search: urlOf(search), order: dead, inventory: urlOf(inventory), payment: dead };
const gwPlain = await gateway({ upstreams: upstreamsA });
const gwRedis = await gateway({ upstreams: upstreamsA, withRedis: true });
const token = `Bearer ${await auth.token({ sub: 'usr_1', roles: ['customer'] })}`;
// Concurrency 1: the load generator, the gateway and search-service share ONE process here, so
// throughput would measure the shared event loop. One request at a time shows the cost of the hop.
const N = 3_000;
const C = 1;
const rows = [];
for (const [label, fn] of [
  ['direct to search-service', () => get(`${urlOf(search)}/search?q=mug&limit=10`)],
  ['through gateway (anonymous, local limiter)', () => get(`${urlOf(gwPlain)}/api/v1/search?q=mug&limit=10`)],
  ['through gateway + JWT verification', () => get(`${urlOf(gwPlain)}/api/v1/search?q=mug&limit=10`, { authorization: token })],
  ['through gateway + JWT + Redis rate limit', () => get(`${urlOf(gwRedis)}/api/v1/search?q=mug&limit=10`, { authorization: token })],
]) {
  await load(300, C, fn);                                                  // warm-up
  const { times, statuses } = await load(N, C, fn);
  rows.push({ path: label, 'p50 ms': +pct(times, 0.5).toFixed(2), 'p99 ms': +pct(times, 0.99).toFixed(2), statuses: JSON.stringify(statuses) });
}
console.log(`A. ${N} GET /search requests, one at a time (client, gateway and service in one process)`);
console.table(rows);

// ---------------------------------------------------------------- B. what never reaches a service
// 3 000 requests a client should not have sent; how many reach search/product, and what does a
// rejection cost at the edge?
let upstreamHits = 0;
const counting = await listen((req, res) => { upstreamHits += 1; res.end('{}'); });
const strict = (name, limit) => createRateLimiter({ redis, name: `${name}${Math.random()}`, limit, windowMs: 60_000, localLimit: limit });
const gwB = await listen(createGatewayApp({
  logger: quiet, routes: shopflowRoutes(config), config, auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE },
  proxies: createProxies({ routes: shopflowRoutes(config), upstreams: { auth: urlOf(counting), product: urlOf(counting), search: urlOf(counting), order: urlOf(counting), inventory: urlOf(counting), payment: urlOf(counting) }, defaultTimeoutMs: 5_000, logger: quiet }),
  limiters: { userLimiter: strict('u', 100), anonymousLimiter: strict('a', 100) },
}));
const forged = `Bearer ${await auth.token({ sub: 'usr_x', key: auth.otherPrivateKey })}`;
const customer = `Bearer ${await auth.token({ sub: 'usr_c', roles: ['customer'] })}`;
const rowsB = [];
for (const [label, fn] of [
  ['unknown path (scanner)', () => get(`${urlOf(gwB)}/api/v1/.env`)],
  ['forged token on a public route', () => get(`${urlOf(gwB)}/api/v1/products/prd_1`, { authorization: forged })],
  ['customer token on an admin route', () => get(`${urlOf(gwB)}/api/v1/admin/inventory/MUG-1`, { authorization: customer })],
  ['anonymous flood, limit 100 / min', () => get(`${urlOf(gwB)}/api/v1/search?q=x`)],
]) {
  upstreamHits = 0;
  const { times, statuses } = await load(N, 1, fn);
  rowsB.push({ requests: label, statuses: JSON.stringify(statuses), 'reached a service': upstreamHits, 'edge answer p50 ms': +pct(times, 0.5).toFixed(2) });
}
console.log(`\nB. ${N} unwanted requests of each kind, one at a time`);
console.table(rowsB);
gwB.close(); counting.close();

for (const s of [search, product, inventory, gwPlain, gwRedis]) s.close();
await redis.stop();
process.exit(0);
