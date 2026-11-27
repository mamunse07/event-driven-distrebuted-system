import { toIntegrationEvent } from './messages.js';
import { PaymentDomainError } from '../domain/errors.js';

/**
 * RefundPayment (Part 16) — the saga's compensation for a payment that succeeded after the order
 * was already cancelled (payment timeout, expired reservation). Same three layers as ProcessPayment:
 *
 *   T1  lock the payment; REFUNDED already → answer again; INITIATED → not yet decided → retry later
 *   ──  PSP refund OUTSIDE any transaction, idempotency key refund:<orderId> → never two refunds
 *   T2  inbox + mark REFUNDED + PaymentRefunded in the outbox, in one transaction
 */
export class PaymentNotFinalError extends Error {
  constructor(orderId) { super(`payment for ${orderId} has no outcome yet — retry later`); this.name = 'PaymentNotFinalError'; }
}

export function makeRefundPayment({ unitOfWork, payments, outbox, inbox, psp, clock, ids, logger }) {
  const ctx = (command) => ({ ids, correlationId: command.correlationId, causationId: command.messageId });
  const message = (command) => ({ messageId: command.messageId, messageType: command.messageType });

  return async function refundPayment(command) {
    const { orderId, paymentId, amount } = command.payload;

    const step1 = await unitOfWork(async (tx) => {
      const payment = await payments.lockByOrderId(tx, orderId);
      if (!payment || payment.id !== paymentId) throw new PaymentDomainError('UNKNOWN_PAYMENT', `no payment ${paymentId} for order ${orderId}`);
      if (payment.amount !== amount) throw new PaymentDomainError('PAYMENT_MISMATCH', `refund of ${amount}, payment was ${payment.amount}`);
      if (payment.status === 'INITIATED') throw new PaymentNotFinalError(orderId);   // transient: retry
      if (payment.status === 'REFUNDED') {
        return { done: await inbox.runOnce(tx, message(command), async () => {
          await outbox.add(tx, [toIntegrationEvent(payment.refundedEvent(clock.now()), ctx(command))]);
          return { status: 'REFUNDED', replayed: true };
        }) };
      }
      if (payment.status !== 'SUCCEEDED') throw new PaymentDomainError('NOTHING_TO_REFUND', `${payment.status} payment cannot be refunded`);
      return { done: null, providerRef: payment.providerRef, currency: payment.currency };
    });
    if (step1.done) return step1.done.duplicate ? { duplicate: true } : step1.done.result;

    const result = await psp.refund({ idempotencyKey: `refund:${orderId}`, providerRef: step1.providerRef, amount, currency: step1.currency });

    const outcome = await unitOfWork((tx) => inbox.runOnce(tx, message(command), async () => {
      const payment = await payments.lockByOrderId(tx, orderId);
      const now = clock.now();
      const changed = payment.refund(ids.refundId(), result.refundRef, now);
      if (changed) await payments.save(tx, payment);
      await outbox.add(tx, [toIntegrationEvent(payment.refundedEvent(now), ctx(command))]);
      return { status: 'REFUNDED', replayed: !changed };
    }));
    if (outcome.duplicate) return { duplicate: true };
    logger.info({ orderId, paymentId }, 'payment refunded');
    return outcome.result;
  };
}
