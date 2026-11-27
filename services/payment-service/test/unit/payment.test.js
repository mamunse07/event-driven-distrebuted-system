import { describe, it, expect } from 'vitest';
import { Payment, PaymentStatus } from '../../src/domain/payment.js';

const now = new Date('2026-10-07T10:00:00Z');
const make = () => Payment.initiate({ id: 'pay_1', orderId: 'ord_1', amount: 99900, currency: 'EUR', now });

describe('Payment aggregate', () => {
  it('INITIATED → SUCCEEDED, idempotent with the same providerRef', () => {
    const p = make();
    expect(p.succeed('pf_1', now)).toBe(true);
    expect(p.succeed('pf_1', now)).toBe(false);
    expect(p.status).toBe(PaymentStatus.SUCCEEDED);
    expect(p.toOutcomeEvent(now)).toMatchObject({ type: 'PaymentSucceeded', payload: { orderId: 'ord_1', providerRef: 'pf_1' } });
  });

  it('a final payment cannot change its outcome', () => {
    const p = make();
    p.fail('CARD_DECLINED', now);
    expect(() => p.succeed('pf_1', now)).toThrow(/ILLEGAL|FAILED → SUCCEEDED/);
    expect(p.toOutcomeEvent(now)).toMatchObject({ type: 'PaymentFailed', payload: { reason: 'CARD_DECLINED', retryable: false } });
  });

  it('same order with different money is a mismatch, not the same payment', () => {
    expect(() => make().assertSameRequest({ amount: 100, currency: 'EUR' })).toThrow(/already has a payment/);
    expect(() => make().assertSameRequest({ amount: 99900, currency: 'EUR' })).not.toThrow();
  });

  it('rejects invalid money', () => {
    expect(() => Payment.initiate({ id: 'p', orderId: 'o', amount: 0, currency: 'EUR', now })).toThrow(/positive/);
    expect(() => Payment.initiate({ id: 'p', orderId: 'o', amount: 1.5, currency: 'EUR', now })).toThrow(/positive/);
    expect(() => Payment.initiate({ id: 'p', orderId: 'o', amount: 1, currency: 'bdt', now })).toThrow(/ISO/);
  });
});
