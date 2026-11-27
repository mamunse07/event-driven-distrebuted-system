import { Payment } from '../domain/payment.js';
import { toIntegrationEvent } from './messages.js';

/**
 * ProcessPayment — the Part 10.7 case study.
 *
 * The danger: "PSP charged the card, then we crashed before ACK". The command is redelivered,
 * and a naive handler charges AGAIN. The inbox alone does not help: the crash happened
 * before the inbox row was committed, so the redelivery looks brand new.
 *
 * Three layers, each covering a different crash window:
 *
 *   T1  (transaction) create-or-lock the payment row (unique order_id), commit INITIATED
 *        + PaymentInitiated. Already final? → just answer again (inbox for exact redelivery).
 *   ──  PSP call OUTSIDE any transaction, idempotency key = orderId (Part 4.6).
 *        Crash or timeout here → retry → the PSP returns the STORED result, moves no money.
 *   T2  (transaction) inbox.runOnce + mark SUCCEEDED/FAILED + outcome event in the outbox.
 *
 * Why the PSP call is outside a transaction: holding a DB transaction (and a row lock, and a
 * pool connection) open across a 3-second network call to a third party is how pools run dry.
 */
export function makeProcessPayment({ unitOfWork, payments, outbox, inbox, psp, clock, ids, logger }) {
  const ctx = (command) => ({ ids, correlationId: command.correlationId, causationId: command.messageId });
  const message = (command) => ({ messageId: command.messageId, messageType: command.messageType });

  /** Answer for a payment that is already final: once per messageId (inbox), domain-idempotent otherwise. */
  const answerAgain = (tx, payment, command) => inbox.runOnce(tx, message(command), async () => {
    await outbox.add(tx, [toIntegrationEvent(payment.toOutcomeEvent(clock.now()), ctx(command))]);
    return { status: payment.status, replayed: true };
  });

  return async function processPayment(command) {
    const { orderId, amount, currency, paymentToken } = command.payload;

    // ---- T1: durable "we may charge" marker ----
    const step1 = await unitOfWork(async (tx) => {
      const candidate = Payment.initiate({ id: ids.paymentId(), orderId, amount, currency, now: clock.now() });
      const { payment, created } = await payments.createOrLock(tx, candidate);
      payment.assertSameRequest({ amount, currency });              // PAYMENT_MISMATCH → poison
      if (payment.isFinal) return { done: await answerAgain(tx, payment, command) };
      if (created) await outbox.add(tx, [toIntegrationEvent(payment.initiatedEvent(), ctx(command))]);
      return { done: null, paymentId: payment.id };
    });
    if (step1.done) {
      return step1.done.duplicate ? { duplicate: true } : step1.done.result;
    }

    // ---- PSP: outside any transaction; same key on every attempt ----
    const result = await psp.charge({ idempotencyKey: orderId, amount, currency, paymentToken });
    // PspUnavailableError propagates → transient → delayed retry (Part 10.3) with the same key.

    // ---- T2: record the outcome exactly once ----
    const outcome = await unitOfWork((tx) => inbox.runOnce(tx, message(command), async () => {
      const payment = await payments.lockByOrderId(tx, orderId);
      const now = clock.now();
      const changed = result.outcome === 'succeeded'
        ? payment.succeed(result.providerRef, now)
        : payment.fail(result.reason, now);
      if (changed) await payments.save(tx, payment);
      // Even if a concurrent delivery finished first (changed=false), this message gets its answer.
      await outbox.add(tx, [toIntegrationEvent(payment.toOutcomeEvent(now), ctx(command))]);
      return { status: payment.status, replayed: !changed };
    }));
    if (outcome.duplicate) return { duplicate: true };
    logger.info({ orderId, paymentId: step1.paymentId, status: outcome.result.status }, 'payment processed');
    return outcome.result;
  };
}
