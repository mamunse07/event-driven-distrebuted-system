import { reserveForOrder } from '../domain/reserve-for-order.js';
import { toIntegrationEvent, stockLevelEvents } from './messages.js';
import { ApplicationError } from './errors.js';

export const RESERVATION_TTL_MS = 20 * 60 * 1000; // > payment timeout (15 min) — Part 4.5

/**
 * Command handlers for ReserveInventory, ReleaseInventory, CommitReservation.
 * Transport-agnostic: Part 10's RabbitMQ consumer will call these with the command envelope.
 *
 * TWO layers of idempotency (Part 8.5):
 *   1. Inbox  — the SAME message redelivered (same messageId) is skipped entirely: no work, no new events.
 *   2. Domain — a NEW message asking for the same thing (saga retry → new messageId) is answered
 *               again WITHOUT changing stock, so the saga still receives its reply.
 */
export function makeCommandHandlers({ unitOfWork, stock, outbox, clock, ids, inbox }) {
  const ctx = (command) => ({ ids, correlationId: command.correlationId, causationId: command.messageId });

  /** Inbox wrapper: the dedup record and the business change commit in ONE transaction. */
  const once = (handler) => (command) => unitOfWork(async (tx) => {
    const outcome = await inbox.runOnce(
      tx,
      { messageId: command.messageId, messageType: command.messageType },
      () => handler(tx, command),
    );
    return outcome.duplicate ? { duplicate: true } : outcome.result;
  });

  async function reserveInventory(tx, command) {
    const { orderId, lines } = command.payload;
    const now = clock.now();
    const items = await stock.loadForUpdate(tx, lines.map((l) => l.sku));
    // Part 38.1: a RE-SENT ReserveInventory (saga timeout → new messageId) can arrive AFTER CommitReservation —
    // the RabbitMQ outage lab: Reserve → Commit → Reserve for 37 of 280 orders. The reservation row is gone by
    // then, so "not reserved yet" looked true and the stock was reserved AGAIN for an order already sold: a
    // phantom reservation, held until the 20-minute sweep. A SALE for the order means: done, nothing to reserve,
    // and no reply (the saga is past waiting; a reply would only be a late duplicate).
    const sold = await stock.findSaleMovements(tx, orderId, lines.map((l) => l.sku));
    if (sold.size > 0) return { type: 'AlreadyCommitted', orderId, skus: [...sold] };
    // Lines not yet reserved for this order — empty when the saga re-sends the command
    const newLines = lines.filter((l) => !items.get(l.sku)?.hasReservation(orderId));
    const result = reserveForOrder({ orderId, lines, stockItemsBySku: items, now });
    const events = [result];
    if (result.type === 'InventoryReserved' && newLines.length > 0) {
      await stock.insertReservations(tx, orderId, newLines, new Date(now.getTime() + RESERVATION_TTL_MS));
      const touched = newLines.map((l) => items.get(l.sku));
      events.push(...stockLevelEvents(touched, await stock.saveLevels(tx, touched), now));
    }
    await outbox.add(tx, events.map((e) => toIntegrationEvent(e, ctx(command))));
    return result;
  }

  async function releaseInventory(tx, command) {
    const { orderId, skus } = command.payload;
    const now = clock.now();
    const items = await stock.loadForUpdate(tx, skus);
    const released = [...items.values()].filter((item) => item.release(orderId)); // false if nothing reserved
    await stock.deleteReservations(tx, orderId, skus);
    const result = {
      type: 'InventoryReleased',
      aggregateType: 'Reservation',
      aggregateId: orderId,
      occurredAt: now.toISOString(),
      payload: { orderId, skus, reason: 'COMPENSATION' },
    };
    const events = [result];
    if (released.length > 0) events.push(...stockLevelEvents(released, await stock.saveLevels(tx, released), now));
    await outbox.add(tx, events.map((e) => toIntegrationEvent(e, ctx(command))));
    return result;
  }

  async function commitReservation(tx, command) {
    const { orderId, skus } = command.payload;
    const now = clock.now();
    const items = await stock.loadForUpdate(tx, skus);
    const unknown = skus.filter((sku) => !items.has(sku));
    if (unknown.length > 0) throw new ApplicationError('UNKNOWN_SKU', `unknown SKUs: ${unknown.join(', ')}`);

    // Business-level idempotency: a SALE movement per (order, sku) exists at most once
    const alreadySold = await stock.findSaleMovements(tx, orderId, skus);
    const toCommit = skus.filter((sku) => !alreadySold.has(sku)).map((sku) => items.get(sku));
    if (toCommit.length === 0) return { committed: 0 };

    for (const item of toCommit) {
      const quantity = item.toSnapshot().reservations.find((r) => r.orderId === orderId)?.quantity;
      item.commit(orderId); // throws RESERVATION_NOT_FOUND if there is nothing to commit
      await stock.insertMovement(tx, {
        id: ids.movementId(), sku: item.sku, delta: -quantity, reason: 'SALE', orderId, actor: 'order-saga',
      });
    }
    await stock.deleteReservations(tx, orderId, toCommit.map((i) => i.sku));
    const saved = await stock.saveLevels(tx, toCommit);
    await outbox.add(tx, stockLevelEvents(toCommit, saved, now).map((e) => toIntegrationEvent(e, ctx(command))));
    return { committed: toCommit.length };
  }

  return {
    reserveInventory: once(reserveInventory),
    releaseInventory: once(releaseInventory),
    commitReservation: once(commitReservation),
  };
}
