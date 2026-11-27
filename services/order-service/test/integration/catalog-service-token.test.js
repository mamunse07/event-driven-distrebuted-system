// Part 23.5 — order-service calls product-service AS order-service: client-credentials token, cached.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createServiceTokenProvider } from '@shopflow/service-kit';
import { createHttpCatalogClient } from '../../src/adapters/catalog/http-catalog-client.js';

let server;
let base;
let tokensIssued = 0;
let accepted = new Set();
beforeAll(async () => {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.post('/oauth/token', (req, res) => {                       // a stand-in for auth-service
    const [id, secret] = Buffer.from((req.get('authorization') ?? '').split(' ')[1] ?? '', 'base64').toString().split(':');
    if (id !== 'order-service' || secret !== 'cs_test_secret_123456' || req.body.grant_type !== 'client_credentials') return res.status(401).json({ error: 'invalid_client' });
    tokensIssued += 1;
    const token = `svc-token-${tokensIssued}`;
    accepted.add(token);
    return res.json({ access_token: token, token_type: 'Bearer', expires_in: 300, scope: req.body.scope });
  });
  app.get('/internal/prices', (req, res) => {                    // a stand-in for product-service
    if (!accepted.has((req.get('authorization') ?? '').replace('Bearer ', ''))) return res.status(401).json({ title: 'UNAUTHENTICATED' });
    const skus = String(req.query.skus).split(',');
    return res.json({ data: skus.map((sku) => ({ sku, name: sku, priceMinor: 999, currency: 'EUR' })) });
  });
  server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());

describe('catalog client with a service token', () => {
  it('fetches ONE token for many calls (cache + single-flight) and retries once with a fresh token after a 401', async () => {
    const serviceToken = createServiceTokenProvider({ tokenUrl: `${base}/oauth/token`, clientId: 'order-service', clientSecret: 'cs_test_secret_123456', scope: 'catalog.prices:read' });
    const catalog = createHttpCatalogClient({ baseUrl: base, timeoutMs: 500, deadlineMs: 1_000, maxAttempts: 1, maxConcurrent: 50, maxQueue: 50, serviceToken });
    const results = await Promise.all(Array.from({ length: 20 }, () => catalog.getPricesForSkus(['MUG-1'])));
    expect(results.every((m) => m.get('MUG-1').priceMinor === 999)).toBe(true);
    expect(tokensIssued).toBe(1);

    accepted = new Set();                                         // product-service no longer accepts the cached token
    expect((await catalog.getPricesForSkus(['MUG-1'])).get('MUG-1').priceMinor).toBe(999);
    expect(tokensIssued).toBe(2);
    await catalog.close();
  });

  it('without a valid identity the lookup fails as an upstream error (→ 503 at checkout), never with undefined prices', async () => {
    const bad = createServiceTokenProvider({ tokenUrl: `${base}/oauth/token`, clientId: 'order-service', clientSecret: 'wrong-secret-000000000' });
    const catalog = createHttpCatalogClient({ baseUrl: base, timeoutMs: 500, deadlineMs: 1_000, maxAttempts: 1, maxConcurrent: 5, maxQueue: 5, serviceToken: bad });
    await expect(catalog.getPricesForSkus(['MUG-1'])).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', details: { upstream: 'auth-service' } });
    const anonymous = createHttpCatalogClient({ baseUrl: base, timeoutMs: 500, deadlineMs: 1_000, maxAttempts: 1, maxConcurrent: 5, maxQueue: 5 });
    await expect(anonymous.getPricesForSkus(['MUG-1'])).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', details: { status: 401 } });
    await catalog.close();
    await anonymous.close();
  });
});
