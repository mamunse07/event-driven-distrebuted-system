// Part 38.18 — the consumer-side contract guard
import { describe, it, expect } from 'vitest';
import { withContractValidation } from '../src/index.js';

class Poison extends Error {}
const guard = withContractValidation(async (e) => `handled ${e.eventType}`, { poison: (m) => new Poison(m) });
const env = (payload, extra = {}) => ({ eventType: 'OrderConfirmed', eventVersion: 2, payload, ...extra });
const good = { orderId: 'ord_1', customerId: 'usr_1', paymentId: 'pay_1', total: { amountMinor: 1999, currency: 'EUR' } };

describe('withContractValidation (Part 38.18)', () => {
  it('passes a valid payload and tolerates additive fields', async () => {
    expect(await guard(env(good))).toBe('handled OrderConfirmed');
    expect(await guard(env({ ...good, loyaltyPoints: 3 }))).toBe('handled OrderConfirmed');
  });
  it('turns a broken payload into poison, naming the field', async () => {
    const { total, ...noTotal } = good;
    await expect(guard(env(noTotal))).rejects.toThrow(Poison);
    await expect(guard(env(noTotal))).rejects.toThrow(/required property 'total'/);
  });
  it('a known type at a version this consumer has no contract for is poison too (consumer-first: deploy readers first)', async () => {
    await expect(guard(env(good, { eventVersion: 9 }))).rejects.toThrow(/no contract for OrderConfirmed v9/);
  });
  it('an event type without any contract is passed through (the handler ignores what it does not know)', async () => {
    expect(await guard({ eventType: 'SomethingNew', eventVersion: 1, payload: {} })).toBe('handled SomethingNew');
  });
});
