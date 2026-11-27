import { PaymentDomainError } from './errors.js';

/**
 * Payment aggregate — one per order (unique order_id).
 *
 *   INITIATED ──succeed(providerRef)──▶ SUCCEEDED ──refund(refundId, refundRef)──▶ REFUNDED  (Part 16)
 *       └──────fail(reason)───────────▶ FAILED
 *
 * INITIATED is written and COMMITTED before the PSP is called: it is the durable
 * "we may have charged" marker that makes crash recovery and reconciliation possible.
 */
export const PaymentStatus = Object.freeze({ INITIATED: 'INITIATED', SUCCEEDED: 'SUCCEEDED', FAILED: 'FAILED', REFUNDED: 'REFUNDED' });
const DECLINE_REASONS = new Set(['INSUFFICIENT_FUNDS', 'CARD_EXPIRED', 'CARD_DECLINED']);

export class Payment {
  #s;
  constructor(snapshot) { this.#s = { ...snapshot }; }

  static initiate({ id, orderId, amount, currency, now }) {
    if (!Number.isInteger(amount) || amount <= 0) throw new PaymentDomainError('INVALID_AMOUNT', 'amount must be a positive integer (minor units)');
    if (!/^[A-Z]{3}$/.test(currency)) throw new PaymentDomainError('INVALID_CURRENCY', 'currency must be ISO 4217');
    return new Payment({ id, orderId, amount, currency, status: PaymentStatus.INITIATED, providerRef: null, failureReason: null, createdAt: now, updatedAt: now });
  }

  get id() { return this.#s.id; }
  get orderId() { return this.#s.orderId; }
  get status() { return this.#s.status; }
  get isFinal() { return this.#s.status !== PaymentStatus.INITIATED; }

  /** Same order, different money → never "the same payment". */
  assertSameRequest({ amount, currency }) {
    if (this.#s.amount !== amount || this.#s.currency !== currency) {
      throw new PaymentDomainError('PAYMENT_MISMATCH', `order ${this.#s.orderId} already has a payment of ${this.#s.amount} ${this.#s.currency}`);
    }
  }

  succeed(providerRef, now) {
    if (this.#s.status === PaymentStatus.SUCCEEDED && this.#s.providerRef === providerRef) return false; // idempotent
    if (this.#s.status !== PaymentStatus.INITIATED) throw new PaymentDomainError('ILLEGAL_TRANSITION', `${this.#s.status} → SUCCEEDED`);
    Object.assign(this.#s, { status: PaymentStatus.SUCCEEDED, providerRef, updatedAt: now });
    return true;
  }

  fail(reason, now) {
    if (this.#s.status === PaymentStatus.FAILED) return false;
    if (this.#s.status !== PaymentStatus.INITIATED) throw new PaymentDomainError('ILLEGAL_TRANSITION', `${this.#s.status} → FAILED`);
    if (!DECLINE_REASONS.has(reason) && reason !== 'PROVIDER_ERROR') throw new PaymentDomainError('INVALID_REASON', reason);
    Object.assign(this.#s, { status: PaymentStatus.FAILED, failureReason: reason, updatedAt: now });
    return true;
  }

  get amount() { return this.#s.amount; }
  get currency() { return this.#s.currency; }
  get providerRef() { return this.#s.providerRef; }

  /** Compensation (Part 16): only money that was taken can be given back. */
  refund(refundId, refundRef, now) {
    if (this.#s.status === PaymentStatus.REFUNDED) return false;                        // idempotent
    if (this.#s.status !== PaymentStatus.SUCCEEDED) throw new PaymentDomainError('NOTHING_TO_REFUND', `${this.#s.status} payment cannot be refunded`);
    Object.assign(this.#s, { status: PaymentStatus.REFUNDED, refundId, refundRef, updatedAt: now });
    return true;
  }

  refundedEvent(now) {
    const s = this.#s;
    return {
      type: 'PaymentRefunded', aggregateType: 'Payment', aggregateId: s.id, occurredAt: now.toISOString(),
      payload: { paymentId: s.id, refundId: s.refundId, orderId: s.orderId, amount: s.amount, currency: s.currency },
    };
  }

  /** The reply the saga needs — the same answer however many times it asks. */
  toOutcomeEvent(now) {
    const s = this.#s;
    const base = { aggregateType: 'Payment', aggregateId: s.id, occurredAt: now.toISOString() };
    // REFUNDED: the charge DID succeed; a late status query gets that answer (the saga already knows the rest)
    if (s.status === PaymentStatus.SUCCEEDED || s.status === PaymentStatus.REFUNDED) {
      return { ...base, type: 'PaymentSucceeded', payload: { paymentId: s.id, orderId: s.orderId, amount: s.amount, currency: s.currency, providerRef: s.providerRef } };
    }
    if (s.status === PaymentStatus.FAILED) {
      return { ...base, type: 'PaymentFailed', payload: { paymentId: s.id, orderId: s.orderId, reason: s.failureReason, retryable: s.failureReason === 'INSUFFICIENT_FUNDS' } };
    }
    throw new PaymentDomainError('NOT_FINAL', 'payment has no outcome yet');
  }

  initiatedEvent() {
    const s = this.#s;
    return { type: 'PaymentInitiated', aggregateType: 'Payment', aggregateId: s.id, occurredAt: s.createdAt.toISOString(), payload: { paymentId: s.id, orderId: s.orderId, amount: s.amount, currency: s.currency } };
  }

  toSnapshot() { return { ...this.#s }; }
}
