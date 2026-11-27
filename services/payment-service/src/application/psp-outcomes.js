import { toIntegrationEvent } from './messages.js';
import { PaymentStatus } from '../domain/payment.js';

/**
 * Part 18.3 — two more ways a payment learns its outcome, besides the ProcessPayment reply:
 *
 *   WEBHOOK         PayFast POSTs charge.succeeded / charge.failed. At-least-once, possibly late,
 *                   duplicated or out of order, possibly forged (signature checked in the HTTP adapter).
 *   RECONCILIATION  a job asks PayFast about payments stuck in INITIATED ("what happened to key X?").
 *
 * Both funnel into applyPspOutcome(): the payment row decides, under its lock. Whichever source
 * arrives first finalises the payment and writes the outcome event; the others find it final.
 */
export function makePspOutcomes({ unitOfWork, payments, outbox, psp, clock, ids, logger }) {
  const ctx = (correlationId, causationId) => ({ ids, correlationId, causationId });

  /** @returns {'applied'|'already_final'|'mismatch'|'unknown_payment'} */
  async function applyPspOutcome(tx, orderId, result, { correlationId, causationId }) {
    const payment = await payments.lockByOrderId(tx, orderId);
    if (!payment) return 'unknown_payment';
    const now = clock.now();
    if (payment.status === PaymentStatus.INITIATED) {
      if (result.outcome === 'succeeded') payment.succeed(result.providerRef, now);
      else payment.fail(result.reason ?? 'PROVIDER_ERROR', now);
      await payments.save(tx, payment);
      await outbox.add(tx, [toIntegrationEvent(payment.toOutcomeEvent(now), ctx(correlationId, causationId))]);
      return 'applied';
    }
    const ourSuccess = payment.status === PaymentStatus.SUCCEEDED || payment.status === PaymentStatus.REFUNDED;
    if (ourSuccess === (result.outcome === 'succeeded')) return 'already_final';
    // PSP and we disagree about money. Never flip a final payment silently: alert a human.
    logger.error({ orderId, ours: payment.status, psp: result.outcome }, 'PSP outcome contradicts final payment — investigate');
    return 'mismatch';
  }

  /** Webhook (already signature-verified): dedup by PayFast's event id, then apply. */
  async function handleWebhook(event) {
    return unitOfWork(async (tx) => {
      const { rowCount } = await tx.query(
        `INSERT INTO psp_webhook_events (event_id, type, order_id, outcome, payload) VALUES ($1, $2, $3, 'received', $4)
         ON CONFLICT (event_id) DO NOTHING`,
        [event.id, event.type, event.data?.idempotencyKey ?? null, event]);
      if (rowCount === 0) return { outcome: 'duplicate' };
      let outcome = 'ignored';
      if (event.type === 'charge.succeeded' || event.type === 'charge.failed') {
        const result = { outcome: event.type === 'charge.succeeded' ? 'succeeded' : 'declined', providerRef: event.data.providerRef, reason: event.data.reason };
        outcome = await applyPspOutcome(tx, event.data.idempotencyKey, result, { correlationId: `psp-webhook:${event.id}`, causationId: event.id });
      }
      await tx.query('UPDATE psp_webhook_events SET outcome = $2 WHERE event_id = $1', [event.id, outcome]);
      return { outcome };
    });
  }

  /**
   * Reconciliation: payments INITIATED for longer than `olderThanMs`. TIMING RULE (asserted at
   * startup): olderThanMs > ProcessPayment retry budget + PSP timeout, so no ProcessPayment call
   * can still be in flight for a payment we decide here. PayFast never saw the request → FAILED
   * (PROVIDER_ERROR); a DLQ replay later finds it final and answers again, without charging.
   */
  async function reconcile({ olderThanMs, limit = 100 }) {
    const stale = await payments.findStaleInitiated(new Date(clock.now().getTime() - olderThanMs), limit);
    const counts = { checked: stale.length, succeeded: 0, failed: 0, notFound: 0 };
    for (const orderId of stale) {
      const result = await psp.lookup(orderId);                     // outside any transaction
      const outcome = await unitOfWork((tx) => applyPspOutcome(tx, orderId,
        result ?? { outcome: 'declined', reason: 'PROVIDER_ERROR' }, { correlationId: `reconciliation:${orderId}`, causationId: 'reconciliation' }));
      if (outcome !== 'applied') continue;
      if (!result) counts.notFound += 1;
      else if (result.outcome === 'succeeded') counts.succeeded += 1;
      else counts.failed += 1;
    }
    if (stale.length) logger.warn(counts, 'payments reconciled with PayFast');
    return counts;
  }

  return { handleWebhook, reconcile };
}
