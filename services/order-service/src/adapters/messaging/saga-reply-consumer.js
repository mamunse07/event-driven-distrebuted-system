import { createEventConsumer, PoisonMessageError } from '@shopflow/messaging';
import { withContractValidation } from '@shopflow/contracts';

/** Replies the checkout saga listens to (catalog: consumers include order-service). */
export const SAGA_REPLY_TOPICS = ['inventory.reservation-events.v1', 'payments.payment-events.v1'];
export const sagaGroupId = (config) => `${config.SERVICE_NAME}.checkout-saga`;

/**
 * Driving adapter: Kafka → checkoutSaga.handleReply.
 *
 * BLOCKING retry (ADR-014's default), not retry topics: replies for one order share a partition
 * key (orderId), and the saga is order-sensitive — "PaymentFailed" parked in a retry topic while a
 * later "InventoryReleased" for the same order is processed would be handled in the wrong state.
 * A poison reply therefore stops its partition and lag alerts fire (Part 12).
 *
 * The two topics are NOT ordered relative to each other; the saga does not need them to be:
 * every handler decides from the order's current state (Part 16.4).
 */
export function createSagaReplyConsumer({ kafka, checkoutSaga, groupId, logger, concurrency = 3 }) {
  return createEventConsumer({
    kafka, groupId, topics: SAGA_REPLY_TOPICS, logger, concurrency,
    // Part 38.18: a reply that breaks its contract stops the partition AS POISON (alert, reason) instead of a
    // TypeError deep in the saga that is redelivered forever as "transient"
    handle: withContractValidation((envelope) => checkoutSaga.handleReply(envelope), { poison: (m) => new PoisonMessageError(m) }),
  });
}
