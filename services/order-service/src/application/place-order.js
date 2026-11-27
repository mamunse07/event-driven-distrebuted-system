import { createHash } from 'node:crypto';
import { Order } from '../domain/order.js';
import { OrderLine } from '../domain/order-line.js';
import { ShippingAddress } from '../domain/shipping-address.js';
import { ApplicationError } from './errors.js';
import { toIntegrationEvent, reserveInventoryCommand } from './messages.js';

/** Stable fingerprint of the request, to detect Idempotency-Key reuse with a different body. */
export function hashRequest(request) {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

/**
 * Use case: place an order (asynchronous checkout).
 *   1. Idempotency fast path — a known key returns the existing order.
 *   2. Price the order via the catalog port — OUTSIDE any transaction.
 *   3. One local transaction: claim the key, insert the order, START THE SAGA (Part 16), write
 *      OrderCreated + ReserveInventory to the outbox. Nothing is sent here.
 *
 * @param {{ catalog: import('./ports.js').CatalogPort, unitOfWork: import('./ports.js').UnitOfWork,
 *           orders: import('./ports.js').OrderRepository, idempotency: import('./ports.js').IdempotencyStore,
 *           outbox: import('./ports.js').Outbox, clock: import('./ports.js').Clock,
 *           ids: import('./ports.js').IdGenerator }} deps
 */
export const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60 * 1000;   // Part 18.2, ADR-018

export function makePlaceOrder({ catalog, unitOfWork, orders, idempotency, outbox, clock, ids, saga, timeline, flags, keyTtlMs = IDEMPOTENCY_KEY_TTL_MS }) {
  async function replay(existing, requestHash) {
    if (existing.requestHash !== requestHash) {
      throw new ApplicationError('IDEMPOTENCY_KEY_REUSED',
        'this Idempotency-Key was already used with a different request body');
    }
    const order = await orders.findById(existing.orderId);
    return { order, replayed: true };
  }

  return async function placeOrder({ customerId, idempotencyKey, request, context, contactEmail }) {
    const requestHash = hashRequest(request);

    // 1. Fast path: duplicate submission
    const existing = await idempotency.find(customerId, idempotencyKey, clock.now());
    if (existing) return replay(existing, requestHash);

    // Part 35.6 release toggle: price protection becomes MANDATORY — rolled out per customer, client by
    // client, before it becomes the API rule (Part 36). Default false = today's behaviour.
    if (request.expectedTotalAmount === undefined && flags
        && await flags.getBooleanValue('checkout.require-expected-total', false, { targetingKey: customerId })) {
      throw new ApplicationError('EXPECTED_TOTAL_REQUIRED',
        'send expectedTotalAmount: the total the customer saw (prices can change between review and order)');
    }

    // 2. Price lines from the catalog (network call — never inside a transaction)
    const prices = await catalog.getPricesForSkus(request.items.map((i) => i.sku), context);
    const lines = request.items.map(({ sku, quantity }) => {
      const product = prices.get(sku);
      if (!product) throw new ApplicationError('UNKNOWN_PRODUCT', `product ${sku} is not available`, { sku });
      return OrderLine.of({ sku, productName: product.name, unitPriceMinor: product.priceMinor, currency: product.currency, quantity });
    });

    const order = Order.place({
      id: ids.orderId(),
      customerId,
      currency: request.currency,
      lines,
      shippingAddress: new ShippingAddress(request.shippingAddress),
      now: clock.now(),
    });

    // Hotspot H3: the customer must pay the price they saw
    if (request.expectedTotalAmount !== undefined && request.expectedTotalAmount !== order.total.amountMinor) {
      throw new ApplicationError('PRICE_CHANGED', 'prices changed since the order was reviewed', {
        expectedTotalAmount: request.expectedTotalAmount,
        currentTotalAmount: order.total.amountMinor,
      });
    }

    // 3. One local transaction: key + order + outbox
    const claimed = await unitOfWork(async (tx) => {
      const now = clock.now();
      const ok = await idempotency.claim(tx, {
        customerId, key: idempotencyKey, requestHash, orderId: order.id, now, expiresAt: new Date(now.getTime() + keyTtlMs),
      });
      if (!ok) return false; // a concurrent request with the same key won
      await orders.insert(tx, order);
      // the saga's state is born in the same transaction as the order: no order without a saga
      await saga?.start(tx, order, { paymentToken: request.paymentToken, contactEmail, correlationId: context.correlationId });
      await timeline.append(tx, [{ orderId: order.id, status: order.status, at: order.placedAt }]);   // Part 19 read model
      const [created] = order.pullDomainEvents();
      const event = toIntegrationEvent(created, { ids, context });
      const command = reserveInventoryCommand(order, { ids, context, causationId: event.id });
      await outbox.add(tx, [event, command]);
      return true;
    }, { deadline: context.deadline });                // Part 27.2: no statement outlives the caller

    if (!claimed) return replay(await idempotency.find(customerId, idempotencyKey, clock.now()), requestHash);
    return { order, replayed: false };
  };
}
