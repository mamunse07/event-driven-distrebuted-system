import { OrderStatus } from '../domain/order-status.js';
import {
  toIntegrationEvent, reserveInventoryCommand, processPaymentCommand, releaseInventoryCommand,
  commitReservationCommand, refundPaymentCommand, notificationCommand,
} from './messages.js';

/**
 * Checkout saga ORCHESTRATOR (Part 16.3–16.5). Definition: docs/architecture/checkout-saga.md.
 *
 * State lives in two places, written in ONE local transaction per step:
 *   orders.status            — the BUSINESS state machine (domain/order.js)
 *   checkout_sagas           — the TECHNICAL state: which reply we await, until when, attempts,
 *                              the payment token (until the pivot), refund bookkeeping
 * The awaited reply is DERIVED from the business state (awaitingFor), never set by hand, so the
 * two cannot disagree.
 *
 * Every reply is handled as: lock the order → decide from (status, event) → save state + saga +
 * outbox → commit. A reply that does not fit the current state is NOT an error: it is a duplicate,
 * a late reply after a timeout, or a reordering — each has a defined answer below.
 */
export const AWAITING = Object.freeze({
  RESERVATION: 'INVENTORY_RESERVATION', PAYMENT: 'PAYMENT', RELEASE: 'INVENTORY_RELEASE', REFUND: 'REFUND',
});

/** Part 4.5's timeout table. Payment 15 min < reservation TTL 20 min (inventory). */
export const DEFAULT_SAGA_TIMEOUTS = Object.freeze({
  reservationMs: 30_000,          // ReserveInventory → reply
  reservationResends: 3,          // then cancel with INVENTORY_TIMEOUT
  paymentMs: 15 * 60_000,         // ProcessPayment → reply
  paymentGraceMs: 60_000,         // after the status query (re-sent ProcessPayment)
  compensationMs: 30_000,         // ReleaseInventory / RefundPayment → reply, then exponential
  maxBackoffMs: 10 * 60_000,
  alertAfterAttempts: 5,          // a compensation that keeps failing is an incident
});

const { PENDING, AWAITING_PAYMENT, CONFIRMED, CANCELLING, CANCELLED } = OrderStatus;

/** What the saga waits for, as a pure function of the business state. */
export function awaitingFor(order, saga) {
  switch (order.status) {
    case PENDING: return AWAITING.RESERVATION;
    case AWAITING_PAYMENT: return AWAITING.PAYMENT;
    case CANCELLING: return AWAITING.RELEASE;
    default: return saga.refundStatus === 'REQUESTED' ? AWAITING.REFUND : null;
  }
}

/**
 * @param {object} deps
 * @param {(c: { status: string, placedAt: Date, completedAt: Date }) => void} [deps.onCompleted]
 *   Part 30: called AFTER the commit of the step that ends a checkout (CONFIRMED or CANCELLED) — the
 *   completion SLI ("an order reaches a final state within 60 s") is measured from it. A port: the
 *   application does not know Prometheus.
 */
export function makeCheckoutSaga({ unitOfWork, orders, sagas, outbox, inbox, clock, ids, logger, timeline, timeouts = DEFAULT_SAGA_TIMEOUTS, onCompleted = () => {} }) {
  const t = timeouts;
  const firstWait = { [AWAITING.RESERVATION]: t.reservationMs, [AWAITING.PAYMENT]: t.paymentMs, [AWAITING.RELEASE]: t.compensationMs, [AWAITING.REFUND]: t.compensationMs };
  const backoff = (attempts) => Math.min(t.compensationMs * 2 ** attempts, t.maxBackoffMs);
  const at = (now, ms) => new Date(now.getTime() + ms);

  /** One step's effects, collected and then written together. */
  function step(order, saga, { correlationId, causationId, now }) {
    const meta = { ids, correlationId, causationId, now };
    const messages = [];
    const before = { status: order.status, awaiting: saga.awaiting, refundStatus: saga.refundStatus };
    return {
      meta,
      send: (...m) => messages.push(...m),
      async commit(tx, { resent = false, nextDeadlineMs } = {}) {
        // domain events (OrderConfirmed / OrderCancelled) → outbox
        for (const e of order.pullDomainEvents()) {
          messages.push(toIntegrationEvent(e, { ids, context: { correlationId, requestId: causationId } }));
        }
        // notifications on the two final transitions (step 6, best effort: needs an e-mail)
        if (order.status !== before.status && saga.contactEmail) {
          if (order.status === CONFIRMED) messages.push(notificationCommand(order, 'order-confirmed', saga.contactEmail, meta));
          if (order.status === CANCELLED) messages.push(notificationCommand(order, 'order-cancelled', saga.contactEmail, meta));
        }
        // derive the technical state from the business state
        const awaiting = awaitingFor(order, saga);
        if (awaiting !== before.awaiting) {
          saga.awaiting = awaiting;
          saga.attempts = 0;
          saga.deadlineAt = awaiting ? at(now, firstWait[awaiting]) : null;
        } else if (resent) {
          saga.attempts += 1;
          saga.deadlineAt = at(now, nextDeadlineMs);
        }
        // data minimisation: the token is useless after the payment step, the e-mail after the saga
        if (![PENDING, AWAITING_PAYMENT].includes(order.status)) saga.paymentToken = null;
        if (!saga.awaiting) saga.contactEmail = null;

        if (order.status !== before.status) await orders.saveState(tx, order);
        // Part 19: the timeline read model, in the same transaction (synchronous projection)
        const entries = [];
        if (order.status !== before.status) entries.push({ orderId: order.id, status: order.status, reason: order.cancellationReason, at: now });
        if (saga.refundStatus !== before.refundStatus) entries.push({ orderId: order.id, status: saga.refundStatus === 'DONE' ? 'REFUNDED' : 'REFUND_REQUESTED', at: now });
        if (entries.length) await timeline.append(tx, entries);
        await sagas.save(tx, saga);
        if (messages.length) await outbox.add(tx, messages);
        const completed = order.status !== before.status && [CONFIRMED, CANCELLED].includes(order.status)
          ? { status: order.status, reason: order.cancellationReason ?? null, placedAt: order.placedAt, completedAt: now } : undefined;
        return { status: order.status, awaiting: saga.awaiting, sent: messages.map((m) => m.messageType), completed };
      },
    };
  }

  // ---------------------------------------------------------------- replies
  const onReply = {
    InventoryReserved(order, saga, s) {
      if (order.status === PENDING) {
        order.markInventoryReserved();
        if (!saga.paymentToken) throw new Error(`saga ${order.id} has no payment token`);
        s.send(processPaymentCommand(order, saga.paymentToken, s.meta));
      } else if (order.status === CANCELLING || order.status === CANCELLED) {
        // LATE reply: we already gave up (timeout) — the reservation exists now, give it back
        s.send(releaseInventoryCommand(order, s.meta));
      } // AWAITING_PAYMENT / CONFIRMED: duplicate answer to a re-sent command → nothing to do
    },

    InventoryReservationFailed(order, saga, s, payload) {
      if (order.status === PENDING) order.markInventoryReservationFailed(payload.reason ?? 'INSUFFICIENT_STOCK', s.meta.now);
    },

    PaymentSucceeded(order, saga, s, payload) {
      if (order.status === AWAITING_PAYMENT && !saga.reservationLost) {
        order.markPaymentSucceeded(payload.paymentId, s.meta.now);                     // ← the pivot
        s.send(commitReservationCommand(order, s.meta));
        return;
      }
      if (order.status === AWAITING_PAYMENT && saga.reservationLost) {
        // the stock was released by inventory's TTL while we waited: we cannot ship → cancel + refund
        order.markPaymentFailed('RESERVATION_EXPIRED');
        s.send(releaseInventoryCommand(order, s.meta));
      }
      if ((order.status === CANCELLING || order.status === CANCELLED) && !saga.refundStatus) {
        // money arrived AFTER we gave up on it (Part 4.5): the only compensation left is a refund
        saga.refundStatus = 'REQUESTED';
        saga.refundPaymentId = payload.paymentId;
        s.send(refundPaymentCommand(order, { paymentId: payload.paymentId, amount: payload.amount, reason: 'ORDER_CANCELLED' }, s.meta));
      } // CONFIRMED: duplicate
    },

    PaymentFailed(order, saga, s, payload) {
      if (order.status !== AWAITING_PAYMENT) return;                                    // late / duplicate
      order.markPaymentFailed(payload.reason);
      s.send(releaseInventoryCommand(order, s.meta));                                   // compensate step 2
    },

    InventoryReleased(order, saga, s, payload) {
      if (order.status === CANCELLING) { order.markInventoryReleased(s.meta.now); return; }
      if (order.status === AWAITING_PAYMENT && payload.reason === 'RESERVATION_EXPIRED') {
        saga.reservationLost = true;                                                     // decided on the payment reply
        logger.warn({ orderId: order.id }, 'reservation expired while awaiting payment');
      }
    },

    PaymentRefunded(order, saga) {
      if (saga.refundStatus === 'REQUESTED') saga.refundStatus = 'DONE';
    },
  };

  /** Kafka handler: one reply, one transaction, exactly-once effect via the inbox. */
  async function handleReply(envelope) {
    const apply = onReply[envelope.eventType];
    if (!apply) return { ignored: 'not a saga reply' };                                 // tolerant reader
    const outcome = await unitOfWork((tx) => inbox.runOnce(tx, { messageId: envelope.eventId, messageType: envelope.eventType }, async () => {
      const order = await orders.lockById(tx, envelope.payload.orderId);
      if (!order) return { ignored: 'unknown order' };
      const saga = await sagas.get(tx, order.id);
      if (!saga) return { ignored: 'order has no saga' };                               // placed before Part 16
      const s = step(order, saga, { correlationId: envelope.correlationId, causationId: envelope.eventId, now: clock.now() });
      apply(order, saga, s, envelope.payload);
      return s.commit(tx);
    }));
    if (outcome.result?.completed) onCompleted(outcome.result.completed);          // committed: count it
    return outcome.duplicate ? { duplicate: true } : outcome.result;
  }

  // ---------------------------------------------------------------- timeouts (Part 16.5)
  const onTimeout = {
    [AWAITING.RESERVATION](order, saga, s) {
      if (saga.attempts < t.reservationResends) {
        s.send(reserveInventoryCommand(order, { ids, context: { correlationId: s.meta.correlationId }, causationId: s.meta.causationId, now: s.meta.now }));
        return { resent: true, nextDeadlineMs: t.reservationMs };
      }
      order.markInventoryReservationFailed('INVENTORY_TIMEOUT', s.meta.now);
      s.send(releaseInventoryCommand(order, s.meta));                                   // in case it DID reserve
      return {};
    },
    [AWAITING.PAYMENT](order, saga, s) {
      if (saga.attempts === 0) {
        // status query: re-send the SAME payment request (payment-service is idempotent per order)
        s.send(processPaymentCommand(order, saga.paymentToken, s.meta));
        return { resent: true, nextDeadlineMs: t.paymentGraceMs };
      }
      order.markPaymentFailed('PAYMENT_TIMEOUT');
      s.send(releaseInventoryCommand(order, s.meta));
      return {};
    },
    [AWAITING.RELEASE](order, saga, s) {
      s.send(releaseInventoryCommand(order, s.meta));
      return { resent: true, nextDeadlineMs: backoff(saga.attempts + 1) };
    },
    [AWAITING.REFUND](order, saga, s) {
      s.send(refundPaymentCommand(order, { paymentId: saga.refundPaymentId, amount: order.total.amountMinor, reason: 'ORDER_CANCELLED' }, s.meta));
      return { resent: true, nextDeadlineMs: backoff(saga.attempts + 1) };
    },
  };

  /** Handles every overdue saga, one transaction each. Safe to run on many replicas at once. */
  async function processDueTimeouts({ limit = 100 } = {}) {
    let handled = 0;
    for (; handled < limit; handled += 1) {
      const result = await unitOfWork(async (tx) => {
        const now = clock.now();
        const orderId = await sagas.claimDue(tx, now);                                 // locks the order row
        if (!orderId) return null;
        const order = await orders.lockById(tx, orderId);
        const saga = await sagas.get(tx, orderId);
        const s = step(order, saga, { correlationId: saga.correlationId, causationId: `timeout:${saga.awaiting}:${saga.attempts}`, now });
        const awaited = saga.awaiting;
        const resend = onTimeout[awaited](order, saga, s);
        if (saga.attempts + 1 >= t.alertAfterAttempts && (awaited === AWAITING.RELEASE || awaited === AWAITING.REFUND)) {
          logger.error({ orderId, awaiting: awaited, attempts: saga.attempts + 1 }, 'compensation still unanswered — investigate');
        }
        return { orderId, awaited, ...(await s.commit(tx, resend)) };
      });
      if (!result) break;
      if (result.completed) onCompleted(result.completed);
      logger.info(result, 'saga timeout handled');
    }
    return handled;
  }

  /** Called inside placeOrder's transaction: the saga starts atomically with the order. */
  async function start(tx, order, { paymentToken, contactEmail, correlationId }) {
    await sagas.insert(tx, {
      orderId: order.id, awaiting: AWAITING.RESERVATION, deadlineAt: at(clock.now(), t.reservationMs),
      correlationId, paymentToken, contactEmail,
    });
  }

  return { start, handleReply, processDueTimeouts };
}
