// Part 36 — the edge's share of API evolution: both layers' rate-limit policies (36.4), sunset enforcement and
// deprecated-usage counting per client (36.5). Real HTTP upstream, local rate limiters.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import request from 'supertest';
import { createRateLimiter } from '@shopflow/cache';
import { registry } from '@shopflow/observability';
import { loadConfig } from '../src/config.js';
import { createProxies } from '../src/proxy.js';
import { createGatewayApp } from '../src/app.js';
import { clientLabel } from '../src/middleware/edge-context.js';
import { createTestAuth, ISSUER, AUDIENCE } from './test-auth.js';

const silent = { info() {}, warn() {}, error() {}, debug() {}, fatal() {}, child() { return silent; } };
const noRedis = { client: { eval: async () => { throw new Error('no redis'); } } };
// The upstream behaves like order-service: its own "checkout" policy, and Deprecation on an old request shape
const upstream = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.setHeader('ratelimit-policy', '"checkout";q=10;w=600');
  res.setHeader('ratelimit', '"checkout";r=9;t=600');
  res.setHeader('ratelimit-remaining', '9');                               // the deprecated single-value field
  if (req.headers['x-old-shape']) { res.setHeader('deprecation', '@1796083200'); res.setHeader('sunset', 'Mon, 01 Mar 2027 00:00:00 GMT'); }
  res.end('{}');
});
let auth; let config; let base;
const v1 = (p) => p.replace(/^\/api\/v1/, '');
const routes = [
  { id: 'orders.checkout', methods: ['POST'], match: /^\/api\/v1\/orders$/, upstream: 'order', auth: 'required', roles: ['customer'], rewrite: v1 },
  { id: 'search.v1', methods: ['GET'], match: /^\/api\/v1\/search$/, upstream: 'order', auth: 'public', rewrite: v1,
    deprecation: { at: new Date('2027-01-01T00:00:00Z'), sunset: new Date('2027-07-01T00:00:00Z'), successor: '/api/v2/search' } },
];
const build = (now = () => new Date('2027-03-01T00:00:00Z'), userLimit = 600) => createGatewayApp({
  logger: silent, routes, config, now,
  proxies: createProxies({ routes, upstreams: { order: base }, defaultTimeoutMs: 1_000, logger: silent }),
  auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE },
  limiters: {
    userLimiter: createRateLimiter({ redis: noRedis, name: 'u', limit: userLimit, windowMs: 60_000, localLimit: userLimit }),
    anonymousLimiter: createRateLimiter({ redis: noRedis, name: 'a', limit: 100, windowMs: 60_000, localLimit: 100 }),
  },
});

beforeAll(async () => {
  await new Promise((r) => { upstream.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${upstream.address().port}`;
  auth = await createTestAuth();
  config = loadConfig({
    NODE_ENV: 'test', AUTH_SERVICE_URL: base, PRODUCT_SERVICE_URL: base, SEARCH_SERVICE_URL: base, ORDER_SERVICE_URL: base,
    INVENTORY_SERVICE_URL: base, PAYMENT_SERVICE_URL: base, JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE,
    JWKS_URL: `${base}/jwks`, CORS_ORIGINS: 'https://shop.shopflow.example',
  });
});
afterAll(() => upstream.close());
const bearer = async () => `Bearer ${await auth.token({ sub: 'usr_1', roles: ['customer'] })}`;
const deprecatedCount = async () => Object.fromEntries((await registry.getSingleMetric('gateway_deprecated_responses_total')?.get())?.values
  .map((v) => [`${v.labels.route} ${v.labels.client}`, v.value]) ?? []);

describe('36.4 rate limits: both policies reach the client', () => {
  it('merges the edge policy and the service policy into the draft-11 list fields', async () => {
    const r = await request(build()).post('/api/v1/orders').set('authorization', await bearer()).send({});
    expect(r.headers['ratelimit-policy']).toBe('"edge-user";q=600;w=60, "checkout";q=10;w=600');
    expect(r.headers.ratelimit).toMatch(/^"edge-user";r=599;t=\d+, "checkout";r=9;t=600$/);
    expect(r.headers['ratelimit-remaining']).toBe('9');                   // old single-value field: upstream wins, as before
  });

  it('a 429 at the edge names the violated policy', async () => {
    const app = build(undefined, 1);
    await request(app).post('/api/v1/orders').set('authorization', await bearer()).send({});
    const r = await request(app).post('/api/v1/orders').set('authorization', await bearer()).send({});
    expect(r.status).toBe(429);
    expect(r.body['violated-policies']).toEqual(['edge-user']);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('36.5 deprecation: counted per client, enforced on the sunset date', () => {
  it('labels clients by known name and major version only', () => {
    expect(clientLabel('ios/4.12.0')).toBe('ios/4');
    expect(clientLabel('web/2026.11.2')).toBe('web');
    expect(clientLabel('curl/8.5')).toBe('other');
    expect(clientLabel('ios/4.12.0; injected="x"')).toBe('other');
    expect(clientLabel(undefined)).toBe('unknown');
  });

  it('counts responses that carry Deprecation — a deprecated route and a deprecated request shape alike', async () => {
    const app = build();
    const before = await deprecatedCount();
    await request(app).get('/api/v1/search').set('shopflow-client', 'android/3.2.1');
    await request(app).post('/api/v1/orders').set('authorization', await bearer()).set('shopflow-client', 'ios/4.12.0').set('x-old-shape', '1').send({});
    await request(app).post('/api/v1/orders').set('authorization', await bearer()).set('shopflow-client', 'ios/5.0.0').send({});
    const after = await deprecatedCount();
    expect((after['search.v1 android/3'] ?? 0) - (before['search.v1 android/3'] ?? 0)).toBe(1);
    expect((after['orders.checkout ios/4'] ?? 0) - (before['orders.checkout ios/4'] ?? 0)).toBe(1);
    expect(after['orders.checkout ios/5']).toBeUndefined();               // the new app does not use the old shape
  });

  it('answers 410 Gone with the successor from the sunset date on; before it, the route works', async () => {
    const before = await request(build(() => new Date('2027-06-30T23:59:59Z'))).get('/api/v1/search');
    expect(before.status).toBe(200);
    const after = await request(build(() => new Date('2027-07-01T00:00:00Z'))).get('/api/v1/search');
    expect(after.status).toBe(410);
    expect(after.body).toMatchObject({ title: 'GONE', status: 410 });
    expect(after.headers.link).toBe('</api/v2/search>; rel="successor-version"');
  });
});
