import { z } from 'zod';
import {
  QUEUES, assertWorkQueue, assertRetryQueues, createConsumer, createRetryPolicy, PoisonMessageError,
} from '@shopflow/messaging';
import { ApplicationError } from '../../application/errors.js';
import { InventoryDomainError } from '../../domain/errors.js';

/**
 * Driving adapter: RabbitMQ → command handlers.
 * The adapter knows AMQP and payload shapes; the handlers know neither.
 *
 * Error classification (the most important decision in a consumer):
 *   wrong messageType / invalid payload / domain or application rejection → POISON → DLQ
 *     (retrying the same bytes can never succeed)
 *   everything else (PostgreSQL down, serialization failure, timeout)    → TRANSIENT → delayed retry
 */
/**
 * Retry budgets (Part 10.3) — each must fit the CALLER's patience:
 *   reserve: the saga gives up after 30 s → retrying for minutes is pointless (and harmful:
 *            a late reservation of an already-cancelled order locks stock until its TTL).
 *   release / commit: compensation and completion MUST eventually happen → long budget, then DLQ + alert.
 */
const SHORT = createRetryPolicy({ delaysMs: [200, 1_000, 4_000] });                    // ≈ 5 s
const LONG = createRetryPolicy({ delaysMs: [1_000, 5_000, 30_000, 120_000, 600_000] }); // ≈ 12.6 min

const Sku = z.string().min(1).max(64);
const OrderId = z.string().min(1).max(64);

export const ROUTES = [
  {
    queue: QUEUES.inventoryReserve,
    messageType: 'ReserveInventory',
    payload: z.object({
      orderId: OrderId,
      lines: z.array(z.object({ sku: Sku, quantity: z.number().int().positive().max(100) })).min(1).max(50),
    }),
    handler: 'reserveInventory',
    retry: SHORT,
  },
  {
    queue: QUEUES.inventoryRelease,
    messageType: 'ReleaseInventory',
    payload: z.object({ orderId: OrderId, skus: z.array(Sku).min(1).max(50) }),
    handler: 'releaseInventory',
    retry: LONG,
  },
  {
    queue: QUEUES.inventoryCommit,
    messageType: 'CommitReservation',
    payload: z.object({ orderId: OrderId, skus: z.array(Sku).min(1).max(50) }),
    handler: 'commitReservation',
    retry: LONG,
  },
];

export function toHandler(route, commandHandlers, logger) {
  return async (envelope, { redelivered }) => {
    if (envelope.messageType !== route.messageType) {
      throw new PoisonMessageError(`queue ${route.queue.name} does not accept ${envelope.messageType}`);
    }
    const parsed = route.payload.safeParse(envelope.payload);
    if (!parsed.success) {
      throw new PoisonMessageError(`invalid ${route.messageType} payload: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
    }
    try {
      const outcome = await commandHandlers[route.handler]({ ...envelope, payload: parsed.data });
      logger.info({
        messageId: envelope.messageId, messageType: envelope.messageType, correlationId: envelope.correlationId,
        redelivered, duplicate: outcome?.duplicate === true,
      }, 'command handled');
      return outcome;
    } catch (err) {
      if (err instanceof InventoryDomainError || err instanceof ApplicationError) {
        throw new PoisonMessageError(`${err.code}: ${err.message}`, { cause: err });
      }
      throw err; // transient
    }
  };
}

/** One consumer (= one channel) per queue, so a slow queue cannot starve the others. */
export function createInventoryCommandConsumers({ rabbit, commandHandlers, logger, prefetch = 10, retryOverride }) {
  return ROUTES.map((route) => {
    const retry = retryOverride ?? route.retry;   // tests use millisecond delays
    return createConsumer({
      rabbit,
      queue: route.queue.name,
      prefetch,
      logger,
      retry,
      setup: async (channel) => {
        await assertWorkQueue(channel, route.queue);
        await assertRetryQueues(channel, route.queue, retry);
      },
      handle: toHandler(route, commandHandlers, logger),
    });
  });
}
