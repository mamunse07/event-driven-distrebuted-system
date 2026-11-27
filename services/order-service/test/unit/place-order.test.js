import { describe, it, expect, beforeEach } from 'vitest';
import { makePlaceOrder } from '../../src/application/place-order.js';
import { createFakes } from '../support/fakes.js';
import { assertValidEnvelope } from '@shopflow/messaging';

const request = (overrides = {}) => ({
  currency: 'EUR',
  items: [{ sku: 'TSHIRT-RED-M', quantity: 2 }],
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
  paymentToken: 'tok_visa',
  ...overrides,
});
const context = { requestId: 'req-1', correlationId: 'corr-1' };

describe('placeOrder use case (no database, no HTTP)', () => {
  let fakes;
  let placeOrder;

  beforeEach(() => {
    fakes = createFakes({ prices: { 'TSHIRT-RED-M': { name: 'Red T-Shirt (M)', priceMinor: 1999, currency: 'EUR' } } });
    placeOrder = makePlaceOrder(fakes.deps);
  });

  it('creates a PENDING order and writes OrderCreated + ReserveInventory to the outbox', async () => {
    const { order, replayed } = await placeOrder({ customerId: 'usr_1', idempotencyKey: 'k1', request: request(), context });
    expect(replayed).toBe(false);
    expect(order.status).toBe('PENDING');
    expect(fakes.outboxMessages.map((m) => [m.kind, m.messageType, m.destination, m.routingKey])).toEqual([
      ['event', 'OrderCreated', 'ordering.order-events.v1', order.id],
      ['command', 'ReserveInventory', 'shopflow.commands', 'inventory.reserve'],
    ]);
    const [event, command] = fakes.outboxMessages;
    expect(event.envelope.correlationId).toBe('corr-1');
    expect(command.envelope.causationId).toBe(event.id); // the command was caused by the event
    fakes.outboxMessages.forEach((m) => assertValidEnvelope(m.envelope)); // shared-kernel contract
    expect(fakes.timelineEntries).toEqual([{ orderId: order.id, status: 'PENDING', at: order.placedAt }]);   // Part 19
  });

  it('replays the same order for the same key and body — no second outbox write, no repricing', async () => {
    const first = await placeOrder({ customerId: 'usr_1', idempotencyKey: 'k1', request: request(), context });
    const second = await placeOrder({ customerId: 'usr_1', idempotencyKey: 'k1', request: request(), context });
    expect(second.replayed).toBe(true);
    expect(second.order.id).toBe(first.order.id);
    expect(fakes.outboxMessages).toHaveLength(2);
    expect(fakes.timelineEntries).toHaveLength(1);                            // a replay is not a new history entry
    expect(fakes.deps.catalog.calls).toBe(1);
  });

  it('rejects the same key with a different body', async () => {
    await placeOrder({ customerId: 'usr_1', idempotencyKey: 'k1', request: request(), context });
    await expect(placeOrder({
      customerId: 'usr_1', idempotencyKey: 'k1', request: request({ items: [{ sku: 'TSHIRT-RED-M', quantity: 3 }] }), context,
    })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('scopes keys per customer', async () => {
    const a = await placeOrder({ customerId: 'usr_1', idempotencyKey: 'k1', request: request(), context });
    const b = await placeOrder({ customerId: 'usr_2', idempotencyKey: 'k1', request: request(), context });
    expect(b.order.id).not.toBe(a.order.id);
  });

  it('rejects unknown products and changed prices', async () => {
    await expect(placeOrder({ customerId: 'usr_1', idempotencyKey: 'k2', request: request({ items: [{ sku: 'NOPE', quantity: 1 }] }), context }))
      .rejects.toMatchObject({ code: 'UNKNOWN_PRODUCT' });
    await expect(placeOrder({ customerId: 'usr_1', idempotencyKey: 'k3', request: request({ expectedTotalAmount: 3000 }), context }))
      .rejects.toMatchObject({ code: 'PRICE_CHANGED', details: { currentTotalAmount: 3998 } });
    expect(fakes.outboxMessages).toHaveLength(0);
  });

  it('lets domain rules reject invalid quantities', async () => {
    await expect(placeOrder({ customerId: 'usr_1', idempotencyKey: 'k4', request: request({ items: [{ sku: 'TSHIRT-RED-M', quantity: 0 }] }), context }))
      .rejects.toMatchObject({ code: 'INVALID_QUANTITY' });
  });
});
