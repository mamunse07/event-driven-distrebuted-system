// Part 22 — the edge pipeline against REAL upstream HTTP servers (tiny echo services on random ports).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import request from 'supertest';
import { createHmac } from 'node:crypto';
import { createRateLimiter } from '@shopflow/cache';
import { loadConfig } from '../src/config.js';
import { shopflowRoutes } from '../src/routes.js';
import { createProxies } from '../src/proxy.js';
import { createGatewayApp } from '../src/app.js';
import { createTestAuth, ISSUER, AUDIENCE } from './test-auth.js';

const silent = { info() {}, warn() {}, error() {}, debug() {}, fatal() {}, child() { return silent; } };
const noRedis = { client: { eval: async () => { throw new Error('no redis'); } } };

/** An upstream that echoes what it received; `/slow` never answers in time, `/hang` never answers. */
function echoServer(name) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.startsWith('/orders') && req.headers['x-test-delay']) {
        setTimeout(() => { if (!res.writableEnded) res.end('{}'); }, Number(req.headers['x-test-delay']));
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ upstream: name, method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
  });
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server)); });
}

let servers;
let auth;
let config;
let proxies;
const build = ({ routes, limiters, trustHops = 1, extra = {} } = {}) => {
  const cfg = { ...config, TRUST_PROXY_HOPS: trustHops, ...extra };
  const r = routes ?? shopflowRoutes(cfg);
  proxies = createProxies({ routes: r, upstreams: Object.fromEntries(Object.entries(servers).map(([k, s]) => [k, `http://127.0.0.1:${s.address().port}`])), defaultTimeoutMs: cfg.UPSTREAM_TIMEOUT_MS, logger: silent });
  return createGatewayApp({
    logger: silent, routes: r, proxies, config: cfg,
    auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE },
    limiters: limiters ?? {
      userLimiter: createRateLimiter({ redis: noRedis, name: 'u', limit: 1000, windowMs: 60_000, localLimit: 1000 }),
      anonymousLimiter: createRateLimiter({ redis: noRedis, name: 'a', limit: 1000, windowMs: 60_000, localLimit: 1000 }),
    },
  });
};

beforeAll(async () => {
  servers = { auth: await echoServer('auth'), product: await echoServer('product'), search: await echoServer('search'), order: await echoServer('order'), inventory: await echoServer('inventory'), payment: await echoServer('payment') };
  auth = await createTestAuth();
  config = loadConfig({
    NODE_ENV: 'test', AUTH_SERVICE_URL: 'http://x.local', PRODUCT_SERVICE_URL: 'http://x.local', SEARCH_SERVICE_URL: 'http://x.local', ORDER_SERVICE_URL: 'http://x.local',
    INVENTORY_SERVICE_URL: 'http://x.local', PAYMENT_SERVICE_URL: 'http://x.local', JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE,
    JWKS_URL: 'http://x.local/jwks', CORS_ORIGINS: 'https://shop.shopflow.example', CHECKOUT_TIMEOUT_MS: '300',
  });
});
afterAll(async () => { for (const s of Object.values(servers)) s.close(); });
const bearer = async (sub, roles) => `Bearer ${await auth.token({ sub, roles })}`;

describe('22.1 routing', () => {
  it('routes by path and method, strips /api/v1, keeps the query string', async () => {
    const app = build();
    const res = await request(app).get('/api/v1/products/prd_1?fields=name');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ upstream: 'product', url: '/products/prd_1?fields=name' });
    expect((await request(app).get('/api/v1/search?q=mug')).body).toMatchObject({ upstream: 'search', url: '/search?q=mug' });
  });

  it('answers unknown paths (404) and wrong methods (405 + Allow) itself — nothing reaches a service', async () => {
    const app = build();
    expect((await request(app).get('/api/v1/internal/metrics')).status).toBe(404);
    const res = await request(app).delete('/api/v1/products/prd_1');
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET');
    expect(res.headers['content-type']).toMatch(/problem\+json/);
  });

  it('upstream down → 502 problem; checkout slower than its 300 ms budget → 504', async () => {
    const app = build();
    const down = await createDeadPort();
    const routes = shopflowRoutes({ ...config }).map((r) => r);
    const deadProxies = createProxies({ routes, upstreams: { auth: 'http://127.0.0.1:1', product: `http://127.0.0.1:${down}`, search: 'http://127.0.0.1:1', order: 'http://127.0.0.1:1', inventory: 'http://127.0.0.1:1', payment: 'http://127.0.0.1:1' }, defaultTimeoutMs: 1000, logger: silent });
    const deadApp = createGatewayApp({ logger: silent, routes, proxies: deadProxies, config, auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE },
      limiters: { userLimiter: createRateLimiter({ redis: noRedis, name: 'u2', limit: 9, windowMs: 60_000, localLimit: 99 }), anonymousLimiter: createRateLimiter({ redis: noRedis, name: 'a2', limit: 9, windowMs: 60_000, localLimit: 99 }) } });
    const r502 = await request(deadApp).get('/api/v1/products/prd_1');
    expect(r502.status).toBe(502);
    expect(r502.body).toMatchObject({ title: 'UPSTREAM_UNAVAILABLE' });

    const t = performance.now();
    const r504 = await request(app).post('/api/v1/orders').set('authorization', await bearer('usr_1', ['customer'])).set('x-test-delay', '2000').send({ items: [] });
    expect(r504.status).toBe(504);
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe('22.2 authentication and coarse-grained authorization', () => {
  it('admin routes: no token 401, customer 403, admin 200 — and the token is forwarded for the service to verify again', async () => {
    const app = build();
    expect((await request(app).post('/api/v1/admin/products').send({})).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/products').set('authorization', await bearer('usr_1', ['customer'])).send({})).status).toBe(403);
    const token = await bearer('ops_1', ['admin']);
    const ok = await request(app).post('/api/v1/admin/products').set('authorization', token).send({ name: 'x' });
    expect(ok.status).toBe(200);
    expect(ok.body.headers.authorization).toBe(token);
  });

  it('public routes: anonymous is fine, but a token that IS sent must be valid', async () => {
    const app = build();
    expect((await request(app).get('/api/v1/products/prd_1')).status).toBe(200);
    const forged = `Bearer ${await auth.token({ sub: 'usr_1', key: auth.otherPrivateKey })}`;
    const r = await request(app).get('/api/v1/products/prd_1').set('authorization', forged);
    expect(r.status).toBe(401);
    expect(r.headers['www-authenticate']).toMatch(/invalid_token/);
    const expired = `Bearer ${await auth.token({ sub: 'usr_1', expiresIn: '-1m' })}`;
    expect((await request(app).get('/api/v1/orders').set('authorization', expired)).body.detail).toBe('token expired');
  });

  it('the PayFast webhook needs no JWT, gets no Authorization header, and arrives byte-for-byte', async () => {
    const app = build();
    const raw = '{"id":"evt_1",  "type":"payment.succeeded","data":{"orderId":"ord_1"}}';   // odd spacing on purpose
    const sig = createHmac('sha256', 'whsec_test').update(raw).digest('hex');
    const res = await request(app).post('/api/v1/payments/webhooks/payfast')
      .set('content-type', 'application/json').set('payfast-signature', `t=1,v1=${sig}`).set('authorization', 'Bearer junk').send(raw);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ upstream: 'payment', url: '/webhooks/payfast', body: raw });
    expect(res.body.headers.authorization).toBeUndefined();
    expect(res.body.headers['payfast-signature']).toBe(`t=1,v1=${sig}`);
  });
});

describe('Part 23: auth routes and the orders split', () => {
  it('login/refresh pass even with an expired token attached (auth: none), which is not forwarded; logout needs a valid one', async () => {
    const app = build();
    const expired = `Bearer ${await auth.token({ sub: 'usr_1', expiresIn: '-1m' })}`;
    const r = await request(app).post('/api/v1/auth/refresh').set('authorization', expired).send({ refreshToken: 'rt_x' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ upstream: 'auth', url: '/auth/refresh' });
    expect(r.body.headers.authorization).toBeUndefined();
    expect((await request(app).post('/api/v1/auth/logout').set('authorization', expired).send({})).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/logout').set('authorization', await bearer('usr_1', ['customer'])).send({})).status).toBe(200);
    expect((await request(app).get('/api/v1/.well-known/jwks.json')).status).toBe(404);          // internal only
  });

  it('GET /orders is customer-only; GET /orders/{id} also admin (Exercise 22.2.1)', async () => {
    const app = build();
    const adminToken = await bearer('adm_1', ['admin']);
    expect((await request(app).get('/api/v1/orders').set('authorization', adminToken)).status).toBe(403);
    expect((await request(app).get('/api/v1/orders/ord_1').set('authorization', adminToken)).status).toBe(200);
  });
});

describe('22.3 rate limiting and body size', () => {
  it('anonymous by client IP, behind ONE trusted proxy: a forged X-Forwarded-For does not buy a new budget', async () => {
    const tiny = (name) => createRateLimiter({ redis: noRedis, name, limit: 2, windowMs: 60_000, localLimit: 2 });
    const app = build({ limiters: { userLimiter: tiny('u3'), anonymousLimiter: tiny('a3') } });
    // the load balancer appends the real client (203.0.113.7); the client prepended a fake one each time
    const send = (fake) => request(app).get('/api/v1/search?q=x').set('x-forwarded-for', `${fake}, 203.0.113.7`);
    expect((await send('1.1.1.1')).status).toBe(200);
    expect((await send('2.2.2.2')).status).toBe(200);
    const third = await send('3.3.3.3');
    expect(third.status).toBe(429);
    expect(third.headers['retry-after']).toBeDefined();
    // a logged-in customer behind the same IP has their own budget
    expect((await request(app).get('/api/v1/orders').set('x-forwarded-for', '203.0.113.7').set('authorization', await bearer('usr_7', ['customer']))).status).toBe(200);
  });

  it('webhooks are exempt from the per-IP limit; body size is checked per route (checkout 32 KB)', async () => {
    const tiny = (name) => createRateLimiter({ redis: noRedis, name, limit: 1, windowMs: 60_000, localLimit: 1 });
    const app = build({ limiters: { userLimiter: tiny('u4'), anonymousLimiter: tiny('a4') } });
    for (let i = 0; i < 3; i += 1) expect((await request(app).post('/api/v1/payments/webhooks/payfast').set('content-type', 'application/json').send('{}')).status).toBe(200);
    const big = await request(app).post('/api/v1/orders').set('authorization', await bearer('usr_8', ['customer']))
      .set('content-type', 'application/json').send(JSON.stringify({ pad: 'x'.repeat(40 * 1024) }));
    expect(big.status).toBe(413);
  });
});

describe('22.4 request and correlation ids', () => {
  it('a new request id at the edge, forwarded and returned; the client value is never adopted', async () => {
    const app = build();
    const res = await request(app).get('/api/v1/products/prd_1').set('x-request-id', 'client-abc').set('x-correlation-id', 'chosen-by-client');
    const id = res.headers['x-request-id'];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.headers['x-request-id']).toBe(id);
    expect(res.body.headers['x-correlation-id']).toBe(id);
    expect(res.body.headers['x-forwarded-for']).toBeDefined();
  });
});

describe('Part 25 deadlines and load shedding at the edge', () => {
  it('every upstream gets x-timeout-ms = route timeout − 100 ms; a client cannot raise it', async () => {
    const app = build();
    const checkout = await request(app).post('/api/v1/orders').set('authorization', await bearer('usr_1', ['customer']))
      .set('x-timeout-ms', '60000').set('idempotency-key', 'k-25').send({});
    expect(checkout.body.headers['x-timeout-ms']).toBe('200');               // CHECKOUT_TIMEOUT_MS 300 in this test
    expect((await request(app).get('/api/v1/products/prd_1')).body.headers['x-timeout-ms']).toBe('4900');
  });

  it('a slow upstream fills only ITS in-flight limit: 503 UPSTREAM_OVERLOADED there, other upstreams unaffected', async () => {
    const app = build({ extra: { UPSTREAM_MAX_IN_FLIGHT: 2 } });
    const token = await bearer('usr_1', ['customer']);
    const slow = Array.from({ length: 5 }, () => request(app).get('/api/v1/orders').set('authorization', token).set('x-test-delay', '200'));
    await new Promise((r) => setTimeout(r, 50));
    const product = await request(app).get('/api/v1/products/prd_1');
    const codes = (await Promise.all(slow)).map((r) => r.status).sort();
    expect(product.status).toBe(200);
    expect(codes).toEqual([200, 200, 503, 503, 503]);
    const shed = (await Promise.all(Array.from({ length: 3 }, () => request(app).get('/api/v1/orders').set('authorization', token).set('x-test-delay', '100'))))
      .find((r) => r.status === 503);
    expect(shed.body.title).toBe('UPSTREAM_OVERLOADED');
    expect(shed.headers['retry-after']).toBe('2');
  });
});

describe('Part 24.8 security headers at the edge', () => {
  it('HSTS, nosniff, a deny-all CSP, no framing, no X-Powered-By; no-store on personal routes', async () => {
    const app = build();
    const res = await request(app).get('/api/v1/orders/ord_1').set('authorization', await bearer('usr_1', ['customer']));
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none';frame-ancestors 'none'");
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await request(app).get('/api/v1/search?q=x')).headers['cache-control']).toBeUndefined();   // public: the service decides
  });
});

describe('22.5 CORS', () => {
  it('preflight from our storefront is answered at the edge; other origins get no CORS headers', async () => {
    const app = build();
    const ok = await request(app).options('/api/v1/orders').set('origin', 'https://shop.shopflow.example').set('access-control-request-method', 'POST');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('https://shop.shopflow.example');
    expect(ok.headers['access-control-allow-headers']).toMatch(/idempotency-key/);
    expect((await request(app).options('/api/v1/orders').set('origin', 'https://evil.example').set('access-control-request-method', 'POST')).status).toBe(403);
    const simple = await request(app).get('/api/v1/products/prd_1').set('origin', 'https://evil.example');
    expect(simple.status).toBe(200);
    expect(simple.headers['access-control-allow-origin']).toBeUndefined();          // the browser will block the read
  });
});

describe('22.6 versioning', () => {
  it('a deprecated v1 route announces Deprecation, Sunset and its successor; v2 goes to the new upstream path', async () => {
    const routes = [
      { id: 'search.v1', methods: ['GET'], match: /^\/api\/v1\/search$/, upstream: 'search', auth: 'public', rewrite: (p) => p.replace(/^\/api\/v1/, ''),
        deprecation: { at: new Date('2027-01-01T00:00:00Z'), sunset: new Date('2027-07-01T00:00:00Z'), successor: '/api/v2/search' } },
      { id: 'search.v2', methods: ['GET'], match: /^\/api\/v2\/search$/, upstream: 'search', auth: 'public', rewrite: (p) => p.replace(/^\/api\/v2\/search/, '/v2/search') },
    ];
    const app = build({ routes });
    const old = await request(app).get('/api/v1/search?q=a');
    expect(old.headers.deprecation).toBe('@1798761600');
    expect(old.headers.sunset).toBe('Thu, 01 Jul 2027 00:00:00 GMT');
    expect(old.headers.link).toBe('</api/v2/search>; rel="successor-version"');
    expect((await request(app).get('/api/v2/search?q=a')).body.url).toBe('/v2/search?q=a');
  });
});

async function createDeadPort() {
  const s = http.createServer();
  await new Promise((r) => { s.listen(0, '127.0.0.1', r); });
  const { port } = s.address();
  await new Promise((r) => { s.close(r); });
  return port;
}

describe('Part 31.6 readiness during shutdown', () => {
  it('answers 503 on /health/ready once shutting down; liveness stays 200', async () => {
    let shutting = false;
    const routes = shopflowRoutes(config);
    const upstreams = Object.fromEntries(Object.entries(servers).map(([k, srv]) => [k, `http://127.0.0.1:${srv.address().port}`]));
    const app = createGatewayApp({ logger: silent, routes, proxies: createProxies({ routes, upstreams, defaultTimeoutMs: 1_000, logger: silent }),
      config, auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE }, limiters: {}, isShuttingDown: () => shutting });
    expect((await request(app).get('/health/ready')).status).toBe(200);
    shutting = true;
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'shutting_down' });
    expect((await request(app).get('/health/live')).status).toBe(200);
  });
});

describe('Part 32 fix: the key set cannot be fetched → 503, not 401', () => {
  it('answers 503 AUTH_UNAVAILABLE with Retry-After when the JWKS fetch fails', async () => {
    const routes = shopflowRoutes(config);
    const upstreams = Object.fromEntries(Object.entries(servers).map(([k, srv]) => [k, `http://127.0.0.1:${srv.address().port}`]));
    const app = createGatewayApp({ logger: silent, routes, proxies: createProxies({ routes, upstreams, defaultTimeoutMs: 1_000, logger: silent }),
      config, auth: { jwks: async () => { throw new TypeError('fetch failed'); }, issuer: ISSUER, audience: AUDIENCE },
      limiters: {
        userLimiter: createRateLimiter({ redis: noRedis, name: 'u', limit: 1000, windowMs: 60_000, localLimit: 1000 }),
        anonymousLimiter: createRateLimiter({ redis: noRedis, name: 'a', limit: 1000, windowMs: 60_000, localLimit: 1000 }),
      } });
    const res = await request(app).get('/api/v1/orders').set('authorization', `Bearer ${await auth.token({ sub: 'usr_1', roles: ['customer'] })}`);
    expect(res.status).toBe(503);
    expect(res.body.title).toBe('AUTH_UNAVAILABLE');
    expect(res.headers['retry-after']).toBe('1');
  });
});
