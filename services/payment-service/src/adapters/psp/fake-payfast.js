import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PspUnavailableError, PspIdempotencyConflictError } from './errors.js';

/**
 * In-memory stand-in for PayFast that behaves like a real PSP where it matters:
 *
 *  - Idempotency keys: a repeated request with the same key returns the STORED result and
 *    moves no money. The same key with a different amount → 409-style conflict.
 *  - Test tokens decide the outcome: tok_ok, tok_insufficient_funds, tok_expired, tok_declined.
 *  - Fault injection:
 *      failNext({ beforeCharge: true }) → "timeout" without charging (request never arrived)
 *      failNext({ afterCharge: true })  → charges, THEN "times out" (the response was lost)
 *
 * `chargedCount(key)` counts real money movements — what the customer sees on the statement.
 *
 * Part 38.5: `latency` ({ ms, window: [startEpochMs, endEpochMs] | null }) — a SLOW PayFast. The decision is made
 * after the delay, so a request the caller abandoned still charges (exactly what a real PSP may do).
 *
 * Part 18: like a real PSP it also
 *  - answers `lookup(idempotencyKey)` — "what do you know about this request?" (reconciliation)
 *  - emits a WEBHOOK event for every decided charge (`webhooks`), which tests deliver — late,
 *    twice, out of order — to payment-service's API, signed with signWebhook().
 */
export function createFakePayFast({ supportsIdempotency = true, latency = { ms: 0, window: null } } = {}) {
  const slow = async () => {
    if (!latency.ms) return;
    const now = Date.now();
    if (!latency.window || (now >= latency.window[0] && now < latency.window[1])) await sleep(latency.ms);
  };
  const byKey = new Map();
  const ledger = [];             // every real money movement
  const faults = [];
  const webhooks = [];           // events PayFast would POST to our webhook endpoint

  const outcomeForToken = (token) => {
    switch (token) {
      case 'tok_ok': return { outcome: 'succeeded' };
      case 'tok_insufficient_funds': return { outcome: 'declined', reason: 'INSUFFICIENT_FUNDS' };
      case 'tok_expired': return { outcome: 'declined', reason: 'CARD_EXPIRED' };
      default: return { outcome: 'declined', reason: 'CARD_DECLINED' };
    }
  };

  return {
    async charge({ idempotencyKey, amount, currency, paymentToken }) {
      await slow();
      const fault = faults.shift();
      if (fault?.beforeCharge) throw new PspUnavailableError('PayFast timeout (no charge)');

      if (supportsIdempotency && byKey.has(idempotencyKey)) {
        const stored = byKey.get(idempotencyKey);
        if (stored.amount !== amount || stored.currency !== currency) {
          throw new PspIdempotencyConflictError(`idempotency key ${idempotencyKey} reused with a different amount`);
        }
        if (fault?.afterCharge) throw new PspUnavailableError('PayFast timeout (stored result not delivered)');
        return stored.result;
      }

      const decided = outcomeForToken(paymentToken);
      const result = decided.outcome === 'succeeded'
        ? { outcome: 'succeeded', providerRef: `pf_${randomUUID()}` }
        : decided;
      if (result.outcome === 'succeeded') ledger.push({ idempotencyKey, amount, currency, providerRef: result.providerRef });
      byKey.set(idempotencyKey, { amount, currency, result });
      webhooks.push({
        id: `evt_${randomUUID()}`,
        type: result.outcome === 'succeeded' ? 'charge.succeeded' : 'charge.failed',
        created: Math.floor(Date.now() / 1000),
        data: { idempotencyKey, amount, currency, providerRef: result.providerRef ?? null, reason: result.reason ?? null },
      });

      if (fault?.afterCharge) throw new PspUnavailableError('PayFast timeout (charged, response lost)');
      return result;
    },

    /** Refund of an earlier charge (Part 16). Same idempotency rules as charge. Negative ledger entry. */
    async refund({ idempotencyKey, providerRef, amount, currency }) {
      const fault = faults.shift();
      if (fault?.beforeCharge) throw new PspUnavailableError('PayFast timeout (no refund)');
      if (byKey.has(idempotencyKey)) {
        const stored = byKey.get(idempotencyKey);
        if (stored.amount !== amount) throw new PspIdempotencyConflictError(`idempotency key ${idempotencyKey} reused with a different amount`);
        if (fault?.afterCharge) throw new PspUnavailableError('PayFast timeout (stored refund not delivered)');
        return stored.result;
      }
      const charge = ledger.find((c) => c.providerRef === providerRef && c.amount > 0);
      if (!charge || charge.amount < amount) throw new PspIdempotencyConflictError(`no refundable charge ${providerRef}`);
      const result = { outcome: 'refunded', refundRef: `pfr_${randomUUID()}` };
      ledger.push({ idempotencyKey, amount: -amount, currency, providerRef: result.refundRef, refundOf: providerRef });
      byKey.set(idempotencyKey, { amount, currency, result });
      if (fault?.afterCharge) throw new PspUnavailableError('PayFast timeout (refunded, response lost)');
      return result;
    },

    /** What the PSP knows about a request — null if it never arrived (reconciliation, Part 18.3). */
    async lookup(idempotencyKey) {
      await slow();
      const stored = byKey.get(idempotencyKey);
      return stored ? stored.result : null;
    },
    webhooks,

    failNext(fault) { faults.push(fault); },
    /** Net money the customer lost for this order (charges − refunds), as the bank statement shows it. */
    netCharged: (orderKey) => ledger.filter((c) => c.idempotencyKey === orderKey || c.refundOf && ledger.some((x) => x.idempotencyKey === orderKey && x.providerRef === c.refundOf))
      .reduce((sum, c) => sum + c.amount, 0),
    chargedCount: (key) => ledger.filter((c) => c.idempotencyKey === key).length,
    get ledger() { return [...ledger]; },
  };
}
