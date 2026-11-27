// Part 35.6 — the release toggle checkout.require-expected-total, through the real OpenFeature provider.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFeatureFlags, closeFeatureFlags, bucketOf } from '@shopflow/feature-flags';
import { makePlaceOrder } from '../../src/application/place-order.js';
import { createFakes } from '../support/fakes.js';

const request = (overrides = {}) => ({
  currency: 'EUR', items: [{ sku: 'TSHIRT-RED-M', quantity: 2 }], paymentToken: 'tok_visa',
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
  ...overrides,
});
const context = { requestId: 'r', correlationId: 'c' };
const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe('flag checkout.require-expected-total', () => {
  let dir; let flags; let fakes; let placeOrder;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'of-'));
    writeFileSync(join(dir, 'f.json'), JSON.stringify({ flags: { 'checkout.require-expected-total': {
      description: 't', owner: 'checkout', type: 'release', expires: '2099-01-01', state: 'ENABLED',
      variants: { on: true, off: false }, defaultVariant: 'off', allow: { on: ['usr_pilot'] }, rollout: { variant: 'on', percentage: 20 },
    } } }));
    flags = await createFeatureFlags({ file: join(dir, 'f.json'), logger: silent, reloadMs: 0 });
  });
  afterAll(async () => { await closeFeatureFlags(); rmSync(dir, { recursive: true, force: true }); });
  const setup = (f) => {
    fakes = createFakes({ prices: { 'TSHIRT-RED-M': { name: 'Red T-Shirt (M)', priceMinor: 1999, currency: 'EUR' } } });
    placeOrder = makePlaceOrder({ ...fakes.deps, flags: f });
  };

  it('ON for a customer: an order without expectedTotalAmount is refused before anything is priced or written', async () => {
    setup(flags);
    await expect(placeOrder({ customerId: 'usr_pilot', idempotencyKey: 'k1', request: request(), context }))
      .rejects.toMatchObject({ code: 'EXPECTED_TOTAL_REQUIRED' });
    expect(fakes.outboxMessages).toEqual([]);
  });

  it('ON, with the total: the order is placed', async () => {
    setup(flags);
    const { order } = await placeOrder({ customerId: 'usr_pilot', idempotencyKey: 'k2', request: request({ expectedTotalAmount: 3998 }), context });
    expect(order.status).toBe('PENDING');
  });

  it('OFF for a customer outside the rollout: today\'s behaviour', async () => {
    setup(flags);
    const outside = Array.from({ length: 50 }, (_, i) => `usr_${i}`).find((id) => bucketOf('checkout.require-expected-total', id) >= 20);
    const { order } = await placeOrder({ customerId: outside, idempotencyKey: 'k3', request: request(), context });
    expect(order.status).toBe('PENDING');
  });

  it('no flags at all (no file, or flags not wired): today\'s behaviour', async () => {
    setup(undefined);
    const { order } = await placeOrder({ customerId: 'usr_pilot', idempotencyKey: 'k4', request: request(), context });
    expect(order.status).toBe('PENDING');
  });
});
