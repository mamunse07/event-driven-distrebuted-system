import { InventoryDomainError } from './errors.js';

/**
 * Domain Service: একটি order-এর সব line all-or-nothing reserve করে।
 * একাধিক StockItem aggregate জড়িত — তাই কোনো একটির method নয়।
 *
 * @param {{ orderId: string, lines: {sku: string, quantity: number}[],
 *           stockItemsBySku: Map<string, import('./stock-item.js').StockItem>,
 *           now?: Date }} input
 * @returns domain event: InventoryReserved | InventoryReservationFailed
 */
export function reserveForOrder({ orderId, lines, stockItemsBySku, now = new Date() }) {
  if (typeof orderId !== 'string' || orderId === '' || !Array.isArray(lines) || lines.length === 0) {
    throw new InventoryDomainError('INVALID_RESERVATION_REQUEST', 'orderId and at least one line are required');
  }

  // Phase 1 — validate everything, mutate nothing
  const shortages = [];
  for (const { sku, quantity } of lines) {
    const item = stockItemsBySku.get(sku);
    if (!item) {
      shortages.push({ sku, requested: quantity, available: 0 });
    } else if (!item.canReserve(orderId, quantity)) {
      shortages.push({ sku, requested: quantity, available: item.available });
    }
  }

  const event = (type, payload) => ({
    type,
    aggregateType: 'Reservation',
    aggregateId: orderId,
    occurredAt: now.toISOString(),
    payload,
  });

  if (shortages.length > 0) {
    return event('InventoryReservationFailed', { orderId, reason: 'INSUFFICIENT_STOCK', shortages });
  }

  // Phase 2 — apply (idempotent per StockItem)
  for (const { sku, quantity } of lines) {
    stockItemsBySku.get(sku).reserve(orderId, quantity);
  }

  return event('InventoryReserved', {
    orderId,
    lines: lines.map(({ sku, quantity }) => ({ sku, quantity })),
  });
}
