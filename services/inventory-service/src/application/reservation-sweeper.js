import { toIntegrationEvent, stockLevelEvents } from './messages.js';

/**
 * Reservation TTL sweeper (Part 4.5 safety net, built in Part 16.5).
 *
 * A reservation that outlives RESERVATION_TTL_MS (20 min) belongs to a saga that died or lost
 * contact. Without this, the stock stays blocked forever. The saga normally decides long before
 * (payment timeout 15 min + 1 min grace), so the sweeper should almost never fire — when it does,
 * InventoryReleased { reason: RESERVATION_EXPIRED } tells the saga, which then refuses to confirm
 * a payment for stock it no longer holds (order-service: cancel + refund).
 *
 * Race with CommitReservation: both lock the same stock rows (loadForUpdate). The sweeper re-reads
 * the expired lines UNDER the lock, so whichever commits first wins; the loser sees nothing to do
 * (commit after a sweep → RESERVATION_NOT_FOUND → DLQ + alert: the TTL was too short).
 */
export function makeReservationSweeper({ pool, unitOfWork, stock, outbox, clock, ids, logger }) {
  return async function sweepExpiredReservations({ limit = 100 } = {}) {
    const candidates = await stock.findOrdersWithExpiredReservations(pool, clock.now(), limit);
    let released = 0;
    for (const orderId of candidates) {
      const done = await unitOfWork(async (tx) => {
        const now = clock.now();
        const hinted = await stock.expiredSkus(tx, orderId, now);
        if (hinted.length === 0) return false;
        const items = await stock.loadForUpdate(tx, hinted);           // locks the stock rows
        const skus = await stock.expiredSkus(tx, orderId, now);        // decide under the lock
        if (skus.length === 0) return false;                           // committed or released meanwhile
        const touched = skus.map((sku) => items.get(sku)).filter((item) => item.release(orderId));
        await stock.deleteReservations(tx, orderId, skus);
        const events = [{
          type: 'InventoryReleased', aggregateType: 'Reservation', aggregateId: orderId, occurredAt: now.toISOString(),
          payload: { orderId, skus, reason: 'RESERVATION_EXPIRED' },
        }];
        if (touched.length > 0) events.push(...stockLevelEvents(touched, await stock.saveLevels(tx, touched), now));
        const ctx = { ids, correlationId: `reservation-expiry:${orderId}`, causationId: 'reservation-sweeper' };
        await outbox.add(tx, events.map((e) => toIntegrationEvent(e, ctx)));
        return true;
      });
      if (done) {
        released += 1;
        logger.warn({ orderId }, 'expired reservation released — its saga did not decide in time');
      }
    }
    return released;
  };
}
