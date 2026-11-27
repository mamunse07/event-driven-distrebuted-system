import { createEvent, toOutboxMessage } from '@shopflow/messaging';

/** Integration events published by payment-service. Must match docs/architecture/catalog.yaml. */
const PRODUCER = 'payment-service';
const TOPIC = 'payments.payment-events.v1';
const TYPES = new Set(['PaymentInitiated', 'PaymentSucceeded', 'PaymentFailed', 'PaymentRefunded']);

export function toIntegrationEvent({ type, aggregateType, aggregateId, payload, occurredAt }, { ids, correlationId, causationId }) {
  if (!TYPES.has(type)) throw new Error(`No route for ${type}`);
  const envelope = createEvent({
    id: ids.messageId(), type, occurredAt, producer: PRODUCER,
    aggregateType, aggregateId, correlationId, causationId, payload,
  });
  return toOutboxMessage(envelope, { destination: TOPIC, routingKey: payload.orderId }); // key = orderId (Part 4)
}
