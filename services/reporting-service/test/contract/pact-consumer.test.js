// Consumer-driven contract (Pact): reporting-service declares WHICH fields of order events it
// actually uses. The pact file lands in packages/contracts/pacts/ (our file-based "broker");
// order-service's build verifies its real messages against it (Part 14.6).
import { describe, it, expect } from 'vitest';
import pact from '@pact-foundation/pact';
import { makeOrderFactsProjection } from '../../src/application/order-facts-projection.js';

const { MessageConsumerPact, MatchersV3, asynchronousBodyHandler } = pact;
const { like, integer, regex, uuid, eachLike, datetime } = MatchersV3;
const PACT_DIR = new URL('../../../../packages/contracts/pacts/', import.meta.url).pathname;

/** The real projection, with a fake pool that only records the statements. */
function projection() {
  const statements = [];
  const apply = makeOrderFactsProjection({ pool: { query: async (sql, params) => { statements.push({ sql, params }); return { rowCount: 1 }; } } });
  return { apply: (body) => apply(body, { partition: 0, offset: '0' }), statements };
}
const envelope = (eventType, payload) => ({
  eventId: uuid('0192f1c4-8a2e-7b3c-9d10-5e6f7a8b9c0d'),
  eventType,
  eventVersion: integer(1),
  occurredAt: datetime("yyyy-MM-dd'T'HH:mm:ss.SSSX", '2026-10-08T10:00:00.000Z'),
  payload,
});
const currency = regex(/^[A-Z]{3}$/, 'EUR');

describe('reporting-service ← order-service (message pact)', () => {
  const messagePact = new MessageConsumerPact({
    consumer: 'reporting-service', provider: 'order-service', dir: PACT_DIR, logLevel: 'error',
  });

  it('OrderCreated: needs orderId, customerId, currency, totalAmount, lines', async () => {
    const p = projection();
    await messagePact.expectsToReceive('an OrderCreated event')
      .withContent(envelope('OrderCreated', {
        orderId: like('ord_1'), customerId: like('usr_1'), currency, totalAmount: integer(4897),
        lines: eachLike({ sku: like('MUG-BLUE') }),
      }))
      .verify(asynchronousBodyHandler(p.apply));
    expect(p.statements).toHaveLength(1);
  });

  it('OrderConfirmed v1: needs orderId, paymentId, totalAmount, currency', async () => {
    const p = projection();
    await messagePact.expectsToReceive('an OrderConfirmed event')
      .withContent(envelope('OrderConfirmed', {
        orderId: like('ord_1'), customerId: like('usr_1'), paymentId: like('pay_1'), totalAmount: integer(4897), currency,
      }))
      .verify(asynchronousBodyHandler(p.apply));
    expect(p.statements[0].params).toContain(4897);
  });

  it('OrderCancelled: needs orderId and reason', async () => {
    const p = projection();
    await messagePact.expectsToReceive('an OrderCancelled event')
      .withContent(envelope('OrderCancelled', { orderId: like('ord_2'), customerId: like('usr_1'), reason: like('INSUFFICIENT_STOCK') }))
      .verify(asynchronousBodyHandler(p.apply));
    expect(p.statements).toHaveLength(1);
  });
});
