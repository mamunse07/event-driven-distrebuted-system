import { createEvent, toOutboxMessage } from '@shopflow/messaging';

/** Integration events published by inventory-service. Must match docs/architecture/catalog.yaml. */
const PRODUCER = 'inventory-service';

const ROUTES = {
  InventoryReserved: { topic: 'inventory.reservation-events.v1', key: (p) => p.orderId },
  InventoryReservationFailed: { topic: 'inventory.reservation-events.v1', key: (p) => p.orderId },
  InventoryReleased: { topic: 'inventory.reservation-events.v1', key: (p) => p.orderId },
  StockLevelChanged: { topic: 'inventory.stock-events.v1', key: (p) => p.sku },
};

export function toIntegrationEvent({ type, aggregateType, aggregateId, payload, occurredAt }, { ids, correlationId, causationId }) {
  const route = ROUTES[type];
  if (!route) throw new Error(`No route for ${type}`);
  const envelope = createEvent({
    id: ids.messageId(), type, occurredAt, producer: PRODUCER,
    aggregateType, aggregateId, correlationId, causationId, payload,
  });
  return toOutboxMessage(envelope, { destination: route.topic, routingKey: route.key(payload) });
}

/** StockLevelChanged for every touched SKU — carries a per-SKU version for out-of-order protection. */
export function stockLevelEvents(items, saved, now) {
  return items.map((item) => ({
    type: 'StockLevelChanged',
    aggregateType: 'StockItem',
    aggregateId: item.sku,
    occurredAt: now.toISOString(),
    payload: {
      sku: item.sku,
      productId: saved.get(item.sku).productId,
      onHand: item.onHand,
      available: item.available,
      stockVersion: saved.get(item.sku).version,
    },
  }));
}
