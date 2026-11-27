import { ApplicationError } from './errors.js';
import { toIntegrationEvent, stockLevelEvents } from './messages.js';

/** Ops use cases: read a stock level, adjust stock with an audit trail. */
export function makeStockUseCases({ pool, unitOfWork, stock, outbox, clock, ids }) {
  async function getStockLevel(sku) {
    const row = await stock.findLevel(pool, sku);
    if (!row) throw new ApplicationError('NOT_FOUND', `stock item ${sku} not found`);
    return {
      sku: row.sku,
      productId: row.product_id,
      onHand: row.on_hand,
      reserved: row.reserved,
      available: row.on_hand - row.reserved,
      version: row.version,
    };
  }

  async function adjustStock({ sku, delta, reason, note, actor, context }) {
    const now = clock.now();
    await unitOfWork(async (tx) => {
      const items = await stock.loadForUpdate(tx, [sku]);
      const item = items.get(sku);
      if (!item) throw new ApplicationError('NOT_FOUND', `stock item ${sku} not found`);
      item.adjust(delta); // domain: cannot go below reserved
      await stock.insertMovement(tx, { id: ids.movementId(), sku, delta, reason, actor, note });
      const saved = await stock.saveLevels(tx, [item]);
      await outbox.add(tx, stockLevelEvents([item], saved, now)
        .map((e) => toIntegrationEvent(e, { ids, correlationId: context.correlationId, causationId: context.requestId })));
    });
    return getStockLevel(sku);
  }

  return { getStockLevel, adjustStock };
}
