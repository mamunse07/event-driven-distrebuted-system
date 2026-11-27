import { describe, it, expect } from 'vitest';
import { Order } from '../../../src/domain/order.js';
import { OrderLine } from '../../../src/domain/order-line.js';
import { OrderStatus } from '../../../src/domain/order-status.js';
import { ShippingAddress } from '../../../src/domain/shipping-address.js';

const address = (overrides = {}) => new ShippingAddress({
  recipientName: 'Test Customer', line1: 'Musterstraße 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE', ...overrides,
});
const line = (sku, price, qty, currency = 'EUR') =>
  OrderLine.of({ sku, productName: `Product ${sku}`, unitPriceMinor: price, currency, quantity: qty });
const place = () => Order.place({
  id: 'ord_1', customerId: 'usr_1', currency: 'EUR',
  lines: [line('TSHIRT-RED-M', 1999, 2), line('MUG-BLUE', 899, 1)],
  shippingAddress: address(),
  now: new Date('2026-10-07T10:00:00Z'),
});

describe('ShippingAddress', () => {
  it('validates country-specific postal codes (Exercise 2.5.1)', () => {
    expect(() => address({ postalCode: '1011' })).toThrowError(expect.objectContaining({ code: 'INVALID_ADDRESS' }));
    expect(address({ postalCode: '10115' }).toJSON().postalCode).toBe('10115');
  });
});

describe('Order (service version)', () => {
  it('requires a shipping address and records placedAt', () => {
    expect(() => Order.place({ id: 'o', customerId: 'c', currency: 'EUR', lines: [line('A', 1, 1)] }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ORDER' }));
    expect(place().placedAt.toISOString()).toBe('2026-10-07T10:00:00.000Z');
  });

  it('keeps PII out of OrderCreated', () => {
    const [event] = place().pullDomainEvents();
    expect(event.type).toBe('OrderCreated');
    expect(JSON.stringify(event)).not.toContain('Musterstraße');
  });

  it('still runs the Part 2 state machine with idempotent transitions', () => {
    const order = place();
    expect(order.markInventoryReserved()).toBe(true);
    expect(order.markInventoryReserved()).toBe(false);
    order.markPaymentSucceeded('pay_1');
    expect(order.status).toBe(OrderStatus.CONFIRMED);
  });
});
