// REAL messages built by order-service's own code (domain + messages.js) — not hand-written JSON.
// Used by the producer contract test and by Pact provider verification.
import { Order } from '../../src/domain/order.js';
import { OrderLine } from '../../src/domain/order-line.js';
import { ShippingAddress } from '../../src/domain/shipping-address.js';
import {
  toIntegrationEvent, reserveInventoryCommand, processPaymentCommand, releaseInventoryCommand,
  commitReservationCommand, refundPaymentCommand, notificationCommand,
} from '../../src/application/messages.js';

let n = 0;
const ids = { messageId: () => `0192f1c4-8a2e-7b3c-9d10-${String(++n).padStart(12, '0')}` };
const context = { correlationId: 'corr-contract', requestId: 'req-contract' };
const now = new Date('2026-10-08T10:00:00Z');

function place(id = 'ord_contract_1') {
  return Order.place({
    id, customerId: 'usr_1', currency: 'EUR',
    lines: [
      OrderLine.of({ sku: 'TSHIRT-RED-M', productName: 'Red T-Shirt', unitPriceMinor: 1999, currency: 'EUR', quantity: 2 }),
      OrderLine.of({ sku: 'MUG-BLUE', productName: 'Blue Mug', unitPriceMinor: 899, currency: 'EUR', quantity: 1 }),
    ],
    shippingAddress: new ShippingAddress({ recipientName: 'Test', line1: 'Musterstraße 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' }),
    now,
  });
}

const envelopeOf = (domainEvent) => toIntegrationEvent(domainEvent, { ids, context }).envelope;

export function orderCreatedEvent() {
  return envelopeOf(place().pullDomainEvents()[0]);
}
export function orderConfirmedEvent() {
  const order = place();
  order.pullDomainEvents();
  order.markInventoryReserved();
  order.markPaymentSucceeded('pay_1', now);
  return envelopeOf(order.pullDomainEvents()[0]);
}
export function orderCancelledEvent() {
  const order = place('ord_contract_2');
  order.pullDomainEvents();
  order.markInventoryReservationFailed('INSUFFICIENT_STOCK', now);
  return envelopeOf(order.pullDomainEvents()[0]);
}
export function reserveInventoryCommandMessage() {
  return reserveInventoryCommand(place(), { ids, context, causationId: 'evt-1' }).envelope;
}

// ---- saga commands (Part 16)
const meta = { ids, correlationId: 'corr-contract', causationId: 'evt-1', now };
export const processPaymentCommandMessage = () => processPaymentCommand(place(), 'tok_ok', meta).envelope;
export const releaseInventoryCommandMessage = () => releaseInventoryCommand(place(), meta).envelope;
export const commitReservationCommandMessage = () => commitReservationCommand(place(), meta).envelope;
export const refundPaymentCommandMessage = () =>
  refundPaymentCommand(place(), { paymentId: 'pay_1', amount: 4897, reason: 'ORDER_CANCELLED' }, meta).envelope;
export const notificationCommandMessage = () => notificationCommand(place(), 'order-confirmed', 'kunde@example.com', meta).envelope;
