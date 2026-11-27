import { z } from 'zod';
import {
  QUEUES, assertWorkQueue, assertRetryQueues, createConsumer, createRetryPolicy, PoisonMessageError,
} from '@shopflow/messaging';
import { PaymentDomainError } from '../../domain/errors.js';
import { PspIdempotencyConflictError } from '../psp/errors.js';

/**
 * ProcessPayment retry budget ≈ 2.6 min, well inside the saga's 15-minute payment timeout,
 * so a PSP blip is absorbed without the order being cancelled. After that: DLQ + alert, and
 * the payment row stays INITIATED for reconciliation (Part 18.3).
 */
export const PAYMENT_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000];
export const PAYMENT_RETRY = createRetryPolicy({ delaysMs: PAYMENT_RETRY_DELAYS_MS });
/** Upper bound of one PSP call — enforced by the PSP port since Part 38.5 (adapters/psp/psp-circuit.js). */
export { PSP_CALL_TIMEOUT_MS } from '../psp/psp-circuit.js';

/** A refund is a compensation: it MUST happen. Long budget (≈ 12.6 min), then DLQ = incident (Part 16). */
export const REFUND_RETRY = createRetryPolicy({ delaysMs: [1_000, 5_000, 30_000, 120_000, 600_000] });

const RefundPayment = z.object({
  orderId: z.string().min(1).max(64),
  paymentId: z.string().min(1).max(100),
  amount: z.number().int().positive().max(100_000_000),
  reason: z.string().min(1).max(100),
});

const ProcessPayment = z.object({
  orderId: z.string().min(1).max(64),
  amount: z.number().int().positive().max(100_000_000),   // minor units
  currency: z.string().regex(/^[A-Z]{3}$/),
  paymentToken: z.string().min(1).max(200),
});

export function toHandler(processPayment) {
  return async (envelope) => {
    if (envelope.messageType !== 'ProcessPayment') {
      throw new PoisonMessageError(`unexpected message type ${envelope.messageType}`);
    }
    const parsed = ProcessPayment.safeParse(envelope.payload);
    if (!parsed.success) {
      // never echo the payload: it contains the payment token (RESTRICTED)
      throw new PoisonMessageError(`invalid ProcessPayment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    }
    try {
      return await processPayment({ ...envelope, payload: parsed.data });
    } catch (err) {
      if (err instanceof PaymentDomainError || err instanceof PspIdempotencyConflictError) {
        throw new PoisonMessageError(err.message, { cause: err });
      }
      throw err; // PspUnavailableError, PostgreSQL errors → transient
    }
  };
}

export function toRefundHandler(refundPayment) {
  return async (envelope) => {
    if (envelope.messageType !== 'RefundPayment') throw new PoisonMessageError(`unexpected message type ${envelope.messageType}`);
    const parsed = RefundPayment.safeParse(envelope.payload);
    if (!parsed.success) throw new PoisonMessageError(`invalid RefundPayment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    try {
      return await refundPayment({ ...envelope, payload: parsed.data });
    } catch (err) {
      if (err instanceof PaymentDomainError || err instanceof PspIdempotencyConflictError) throw new PoisonMessageError(err.message, { cause: err });
      throw err; // PaymentNotFinalError, PspUnavailableError, PostgreSQL → transient
    }
  };
}

export function createPaymentCommandConsumers({
  rabbit, processPayment, refundPayment, logger, prefetch = 10, retry = PAYMENT_RETRY, refundRetry = REFUND_RETRY,
}) {
  const consumer = (queue, policy, handle) => createConsumer({
    rabbit, queue: queue.name, prefetch, logger, retry: policy,
    setup: async (ch) => { await assertWorkQueue(ch, queue); await assertRetryQueues(ch, queue, policy); },
    handle,
  });
  return [
    consumer(QUEUES.paymentProcess, retry, toHandler(processPayment)),
    ...(refundPayment ? [consumer(QUEUES.paymentRefund, refundRetry, toRefundHandler(refundPayment))] : []),
  ];
}

/**
 * Part 26.6 — while PayFast's circuit is OPEN, stop taking payment commands from RabbitMQ (backpressure).
 * Without this (Part 25), every message arriving during an outage fails at once, takes a delayed retry,
 * and after ~2.6 min of outage starts landing in the DLQ. Paused, the messages simply wait in their queue.
 *
 *   open       → pause every consumer (deliveries already in hand finish normally)
 *   half-open  → resume with prefetch 1: exactly one message is the trial call
 *   closed     → resume with the normal prefetch
 */
export function pauseWhileCircuitOpen({ circuit, consumers, prefetch = 10, logger }) {
  return circuit.onStateChange(async (state) => {
    if (state === 'open') await Promise.all(consumers.map((c) => c.pause()));
    else if (state === 'half-open') await Promise.all(consumers.map((c) => c.resume({ prefetch: 1 })));
    else await Promise.all(consumers.map((c) => c.resume({ prefetch })));
    logger?.warn({ state, consumers: consumers.map((c) => c.name) }, 'payment consumers follow the PayFast circuit');
  });
}

