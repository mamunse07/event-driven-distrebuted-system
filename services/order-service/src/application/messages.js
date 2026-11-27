import { createEvent, createCommand, toOutboxMessage } from '@shopflow/messaging';

/** Outbox messages produced by order-service. Topics/keys MUST match docs/architecture/catalog.yaml. */
const PRODUCER = 'order-service';

const EVENT_TOPICS = {
  OrderCreated: 'ordering.order-events.v1',
  OrderConfirmed: 'ordering.order-events.v1',
  OrderCancelled: 'ordering.order-events.v1',
};

/** Domain event → integration event (envelope from the messaging shared kernel). */
export function toIntegrationEvent(domainEvent, { ids, context }) {
  const topic = EVENT_TOPICS[domainEvent.type];
  if (!topic) throw new Error(`No route for domain event ${domainEvent.type}`);
  const envelope = createEvent({
    id: ids.messageId(),
    type: domainEvent.type,
    occurredAt: domainEvent.occurredAt,
    producer: PRODUCER,
    aggregateType: domainEvent.aggregateType,
    aggregateId: domainEvent.aggregateId,
    correlationId: context.correlationId,
    causationId: context.requestId,
    payload: domainEvent.payload,
  });
  return toOutboxMessage(envelope, { destination: topic, routingKey: domainEvent.aggregateId }); // key = orderId
}

/** ReserveInventory — contract owned by inventory-service (the receiver). `now` is set on re-sends. */
export function reserveInventoryCommand(order, { ids, context, causationId, now }) {
  const envelope = createCommand({
    id: ids.messageId(),
    type: 'ReserveInventory',
    sentAt: (now ?? order.placedAt).toISOString(),
    sender: PRODUCER,
    correlationId: context.correlationId,
    causationId,
    payload: {
      orderId: order.id,
      lines: order.lines.map((l) => ({ sku: l.sku.value, quantity: l.quantity.value })),
    },
  });
  return toOutboxMessage(envelope, { destination: 'shopflow.commands', routingKey: 'inventory.reserve' });
}

// ---------------------------------------------------------------- saga commands (Part 16)
// Every command carries the saga's correlationId; causationId = the event that triggered it.
function command(type, routing, payload, { ids, correlationId, causationId, now }) {
  const envelope = createCommand({
    id: ids.messageId(), type, sentAt: now.toISOString(), sender: PRODUCER, correlationId, causationId, payload,
  });
  return toOutboxMessage(envelope, routing);
}
const COMMANDS = { destination: 'shopflow.commands' };
const skusOf = (order) => order.lines.map((l) => l.sku.value);

/** Step 3 (pivot). The token is RESTRICTED: never log this message (Part 4.8). */
export const processPaymentCommand = (order, paymentToken, meta) => command('ProcessPayment',
  { ...COMMANDS, routingKey: 'payment.process' },
  { orderId: order.id, amount: order.total.amountMinor, currency: order.currency, paymentToken }, meta);

/** Compensation of step 2. */
export const releaseInventoryCommand = (order, meta) => command('ReleaseInventory',
  { ...COMMANDS, routingKey: 'inventory.release' }, { orderId: order.id, skus: skusOf(order) }, meta);

/** Step 4 — after the pivot, retried until it succeeds. */
export const commitReservationCommand = (order, meta) => command('CommitReservation',
  { ...COMMANDS, routingKey: 'inventory.commit' }, { orderId: order.id, skus: skusOf(order) }, meta);

/** Compensation of a pivot that completed AFTER the saga had given up on it. */
export const refundPaymentCommand = (order, { paymentId, amount, reason }, meta) => command('RefundPayment',
  { ...COMMANDS, routingKey: 'payment.refund' }, { orderId: order.id, paymentId, amount, reason }, meta);

/** Step 6. notificationId is deterministic → the provider dedups a re-sent notification (Part 9). */
export function notificationCommand(order, template, email, meta) {
  const data = template === 'order-confirmed'
    ? { orderId: order.id, total: { amount: order.total.amountMinor, currency: order.currency } }
    : { orderId: order.id, reason: order.cancellationReason };
  return command('NotificationRequested',
    { destination: 'shopflow.notifications', routingKey: `notification.email.${template}` },
    { notificationId: `ntf_${order.id}_${template.replace('order-', '')}`, channel: 'email', template, recipient: { email }, data }, meta);
}
