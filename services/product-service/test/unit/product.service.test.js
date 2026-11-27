import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createProductService } from '../../src/services/product.service.js';
import { createHttpApp } from '../../src/app.js';
import { createInMemoryCatalog } from '../support/fakes.js';
import { assertValidEnvelope } from '@shopflow/messaging';
import { assertEnvelopeMatchesContract } from '@shopflow/contracts';
import { createTestAuth, ISSUER, AUDIENCE } from '../support/test-auth.js';

const ctx = { context: { requestId: 'req-1', correlationId: 'corr-1' } };
const tshirt = () => ({
  name: 'Red T-Shirt',
  categoryPath: ['clothing', 't-shirts'],
  variants: [
    { sku: 'TSHIRT-RED-M', label: 'M', attributes: { size: 'M' }, priceMinor: 1999, currency: 'EUR' },
    { sku: 'TSHIRT-RED-L', label: 'L', attributes: { size: 'L' }, priceMinor: 1999, currency: 'EUR' },
  ],
});

describe('product service (layered, with in-memory repositories)', () => {
  let catalog;
  let service;

  beforeEach(() => {
    catalog = createInMemoryCatalog();
    service = createProductService(catalog.deps);
  });

  it('creates an unpublished product and writes ProductCreated with full state to the outbox', async () => {
    const p = await service.createProduct(tshirt(), ctx);
    expect(p).toMatchObject({ published: false, version: 1 });
    const [msg] = catalog.outboxMessages;
    expect(msg).toMatchObject({ destination: 'catalog.product-events.v1', routingKey: p._id, messageType: 'ProductCreated' });
    expect(msg.envelope.payload).toMatchObject({ productId: p._id, version: 1, variants: [{ sku: 'TSHIRT-RED-M' }, { sku: 'TSHIRT-RED-L' }] });
    assertValidEnvelope(msg.envelope);
  });

  it('rejects a SKU that already belongs to another product — and writes no event', async () => {
    await service.createProduct(tshirt(), ctx);
    await expect(service.createProduct({ ...tshirt(), name: 'Copy' }, ctx)).rejects.toMatchObject({ code: 'SKU_ALREADY_EXISTS' });
    expect(catalog.outboxMessages).toHaveLength(1);
  });

  it('emits ProductUpdated plus one ProductPriceChanged per changed SKU', async () => {
    const p = await service.createProduct(tshirt(), ctx);
    const variants = tshirt().variants.map((v) => (v.sku === 'TSHIRT-RED-L' ? { ...v, priceMinor: 2499 } : v));
    const updated = await service.updateProduct(p._id, 1, { variants }, ctx);
    expect(updated.version).toBe(2);
    const types = catalog.outboxMessages.slice(1).map((m) => [m.messageType, m.envelope.payload.sku ?? null]);
    expect(types).toEqual([['ProductUpdated', null], ['ProductPriceChanged', 'TSHIRT-RED-L']]);
    expect(catalog.outboxMessages.at(-1).envelope.payload).toMatchObject({ oldPriceMinor: 1999, newPriceMinor: 2499, version: 2 });
  });

  it('producer contract (Part 14): every event matches its published schema strictly', async () => {
    const p = await service.createProduct(tshirt(), ctx);
    const variants = tshirt().variants.map((v) => (v.sku === 'TSHIRT-RED-L' ? { ...v, priceMinor: 2499 } : v));
    await service.updateProduct(p._id, 1, { variants }, ctx);
    await service.publishProduct(p._id, 2, ctx);
    expect(catalog.outboxMessages.map((m) => m.messageType)).toEqual(['ProductCreated', 'ProductUpdated', 'ProductPriceChanged', 'ProductPublished']);
    for (const m of catalog.outboxMessages) expect(() => assertEnvelopeMatchesContract(m.envelope)).not.toThrow();
  });

  it('enforces optimistic concurrency and the no-variant-removal rule', async () => {
    const p = await service.createProduct(tshirt(), ctx);
    await expect(service.updateProduct(p._id, 7, { name: 'x' }, ctx)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(service.updateProduct(p._id, 1, { variants: [tshirt().variants[0]] }, ctx))
      .rejects.toMatchObject({ code: 'VARIANT_REMOVAL_NOT_SUPPORTED', details: { skus: ['TSHIRT-RED-L'] } });
  });

  it('publishes idempotently and only published variants are priced for checkout', async () => {
    const p = await service.createProduct(tshirt(), ctx);
    expect(await service.getPricesForSkus(['TSHIRT-RED-M'])).toEqual([]);
    await service.publishProduct(p._id, 1, ctx);
    await service.publishProduct(p._id, 2, ctx); // already published: no second event
    expect(catalog.outboxMessages.filter((m) => m.messageType === 'ProductPublished')).toHaveLength(1);
    expect(await service.getPricesForSkus(['TSHIRT-RED-M', 'NOPE'])).toEqual([
      { sku: 'TSHIRT-RED-M', productId: p._id, name: 'Red T-Shirt (M)', priceMinor: 1999, currency: 'EUR' },
    ]);
  });
});

describe('product HTTP API', () => {
  let app;
  let auth;
  const silent = { info() {}, warn() {}, error() {}, child() { return silent; } };

  beforeEach(async () => {
    auth = await createTestAuth();
    const service = createProductService(createInMemoryCatalog().deps);
    app = createHttpApp({
      logger: silent,
      auth: { jwks: auth.jwks, issuer: ISSUER, audience: AUDIENCE },
      productService: service,
      readiness: async () => ({ ready: true, checks: {} }),
    });
  });

  const admin = async () => `Bearer ${await auth.token({ sub: 'adm_1', roles: ['admin'] })}`;

  it('Part 24 (API3): an admin cannot set server-owned fields (published, version) through the body', async () => {
    for (const extra of [{ published: true }, { version: 99 }, { _id: 'prd_chosen' }]) {
      expect((await request(app).post('/admin/products').set('authorization', await admin()).send({ ...tshirt(), ...extra })).status).toBe(400);
    }
  });

  it('requires an admin token for writes but not for reads', async () => {
    expect((await request(app).post('/admin/products').send(tshirt())).status).toBe(401);
    const customer = `Bearer ${await auth.token({ sub: 'usr_1', roles: ['customer'] })}`;
    expect((await request(app).post('/admin/products').set('authorization', customer).send(tshirt())).status).toBe(403);
    expect((await request(app).get('/products')).status).toBe(200);
  });

  it('runs the full admin flow with ETag / If-Match', async () => {
    const created = await request(app).post('/admin/products').set('authorization', await admin()).send(tshirt());
    expect(created.status).toBe(201);
    expect(created.headers.etag).toBe('"1"');
    const id = created.body.id;

    const noPrecondition = await request(app).post(`/admin/products/${id}/publish`).set('authorization', await admin());
    expect(noPrecondition.status).toBe(428);

    const stale = await request(app).patch(`/admin/products/${id}`).set('authorization', await admin())
      .set('if-match', '"9"').send({ name: 'Renamed' });
    expect(stale.status).toBe(412);

    const published = await request(app).post(`/admin/products/${id}/publish`)
      .set('authorization', await admin()).set('if-match', created.headers.etag);
    expect(published.body).toMatchObject({ published: true, version: 2 });

    const service = `Bearer ${await auth.token({ sub: 'svc:order-service', claims: { scope: 'catalog.prices:read' } })}`;
    const prices = await request(app).get('/internal/prices?skus=TSHIRT-RED-M,TSHIRT-RED-L').set('authorization', service);
    expect(prices.body.data.map((d) => d.sku)).toEqual(['TSHIRT-RED-M', 'TSHIRT-RED-L']);
    expect(prices.headers['cache-control']).toBe('no-store');
    // Part 23.5: no token, a customer token, or a service token without the scope → refused; old public mode gone
    expect((await request(app).get('/internal/prices?skus=TSHIRT-RED-M')).status).toBe(401);
    expect((await request(app).get('/internal/prices?skus=TSHIRT-RED-M').set('authorization', `Bearer ${await auth.token({ sub: 'usr_1' })}`)).status).toBe(403);
    const other = `Bearer ${await auth.token({ sub: 'svc:search-service', claims: { scope: 'catalog.read' } })}`;
    expect((await request(app).get('/internal/prices?skus=TSHIRT-RED-M').set('authorization', other)).status).toBe(403);
    expect((await request(app).get('/products?skus=TSHIRT-RED-M')).status).toBe(400);
    const page = await request(app).get('/products?category=t-shirts');
    expect(page.body.data[0]).not.toHaveProperty('version'); // admin-only fields hidden publicly
  });
});

describe('Part 36.3 — the product list cursor is bound to its category', () => {
  it('pages through a category; a cursor reused for another category is a 400; an old cursor still works', async () => {
    const catalog = createInMemoryCatalog();
    const service = createProductService({ ...catalog.deps, cursorFormat: 'v1' });
    const legacyIssuing = createProductService(catalog.deps);              // the Part 36 default (CURSOR_FORMAT=legacy)
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      const p = await service.createProduct({ ...tshirt(), variants: [{ sku: `TEE-${i}`, priceMinor: 999, currency: 'EUR' }] }, ctx);
      await service.publishProduct(p._id, p.version, ctx);
      ids.push(p._id);
    }
    const p1 = await service.listPublished({ category: 't-shirts', limit: 2 });
    expect(p1.data).toHaveLength(2);
    const p2 = await service.listPublished({ category: 't-shirts', cursor: p1.nextCursor, limit: 2 });
    expect([...p1.data, ...p2.data].map((p) => p._id).sort()).toEqual([...ids].sort());
    await expect(service.listPublished({ category: 'shoes', cursor: p1.nextCursor, limit: 2 }))
      .rejects.toMatchObject({ code: 'CURSOR_QUERY_MISMATCH', status: 400 });
    const old = p1.data.at(-1)._id;                                     // the pre-Part-36 cursor: the last id itself
    expect((await service.listPublished({ category: 't-shirts', cursor: old, limit: 2 })).data.map((p) => p._id)).toEqual(p2.data.map((p) => p._id));
    expect((await legacyIssuing.listPublished({ category: 't-shirts', limit: 2 })).nextCursor).toBe(old);   // what a Part 35 pod can read
  });
});
