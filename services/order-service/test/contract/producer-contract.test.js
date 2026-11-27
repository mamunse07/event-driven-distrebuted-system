// Producer contract test: every message order-service builds matches its published contract
// STRICTLY (no undeclared fields) — "strict in what you send" (Part 14.2).
import { describe, it, expect } from 'vitest';
import { assertValidEnvelope } from '@shopflow/messaging';
import { assertEnvelopeMatchesContract } from '@shopflow/contracts';
import {
  orderCreatedEvent, orderConfirmedEvent, orderCancelledEvent, reserveInventoryCommandMessage,
  processPaymentCommandMessage, releaseInventoryCommandMessage, commitReservationCommandMessage,
  refundPaymentCommandMessage, notificationCommandMessage,
} from './fixtures.js';

describe('order-service produces what its contracts promise', () => {
  it.each([
    ['OrderCreated', orderCreatedEvent],
    ['OrderConfirmed', orderConfirmedEvent],
    ['OrderCancelled', orderCancelledEvent],
    ['ReserveInventory', reserveInventoryCommandMessage],
    ['ProcessPayment', processPaymentCommandMessage],
    ['ReleaseInventory', releaseInventoryCommandMessage],
    ['CommitReservation', commitReservationCommandMessage],
    ['RefundPayment', refundPaymentCommandMessage],
    ['NotificationRequested', notificationCommandMessage],
  ])('%s', (type, build) => {
    const envelope = build();
    expect(envelope.eventType ?? envelope.messageType).toBe(type);
    assertValidEnvelope(envelope);
    expect(() => assertEnvelopeMatchesContract(envelope)).not.toThrow();
  });
});
