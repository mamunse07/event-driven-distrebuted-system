import { DomainError } from './errors.js';
import { Money } from './money.js';
import { OrderLine } from './order-line.js';
import { OrderStatus } from './order-status.js';
import { ShippingAddress } from './shipping-address.js';

const { PENDING, AWAITING_PAYMENT, CONFIRMED, CANCELLING, CANCELLED } = OrderStatus;

export const MAX_LINES_PER_ORDER = 50;

/**
 * Order aggregate root — Part 2 version, extended with:
 *   - shippingAddress (ShippingAddress value object, snapshot)
 *   - placedAt (needed for payment timeouts, Part 16)
 */
export class Order {
  #id;
  #customerId;
  #currency;
  #lines;
  #shippingAddress;
  #placedAt;
  #status;
  #cancellationReason;
  #paymentId;
  #version;
  #pendingEvents = [];

  /** Rehydration constructor — used by the repository. Records no events. */
  constructor({
    id, customerId, currency, lines, shippingAddress, placedAt, status,
    cancellationReason = null, paymentId = null, version = 0,
  }) {
    this.#id = id;
    this.#customerId = customerId;
    this.#currency = currency;
    this.#lines = Object.freeze([...lines]);
    this.#shippingAddress = shippingAddress;
    this.#placedAt = placedAt;
    this.#status = status;
    this.#cancellationReason = cancellationReason;
    this.#paymentId = paymentId;
    this.#version = version;
  }

  static place({ id, customerId, currency, lines, shippingAddress, now = new Date() }) {
    if (typeof id !== 'string' || id === '') {
      throw new DomainError('INVALID_ORDER', 'order id is required');
    }
    if (typeof customerId !== 'string' || customerId === '') {
      throw new DomainError('INVALID_ORDER', 'customerId is required');
    }
    if (!(shippingAddress instanceof ShippingAddress)) {
      throw new DomainError('INVALID_ORDER', 'shippingAddress is required');
    }
    if (!Array.isArray(lines) || lines.length === 0) {
      throw new DomainError('EMPTY_ORDER', 'an order needs at least one line');
    }
    if (lines.length > MAX_LINES_PER_ORDER) {
      throw new DomainError('TOO_MANY_LINES', `an order can have at most ${MAX_LINES_PER_ORDER} lines`);
    }

    const seenSkus = new Set();
    for (const line of lines) {
      if (!(line instanceof OrderLine)) {
        throw new DomainError('INVALID_ORDER_LINE', 'lines must be OrderLine instances');
      }
      if (line.unitPrice.currency !== currency) {
        throw new DomainError('CURRENCY_MISMATCH', `line ${line.sku} is in ${line.unitPrice.currency}, order is in ${currency}`);
      }
      if (seenSkus.has(line.sku.value)) {
        throw new DomainError('DUPLICATE_SKU', `SKU ${line.sku} appears more than once`);
      }
      seenSkus.add(line.sku.value);
    }

    const order = new Order({ id, customerId, currency, lines, shippingAddress, placedAt: now, status: PENDING });
    // Note: the address (PII) is deliberately NOT in the event — consumers don't need it.
    order.#record('OrderCreated', {
      orderId: id,
      customerId,
      currency,
      totalAmount: order.total.amountMinor,
      lines: lines.map((l) => l.toJSON()),
    }, now);
    return order;
  }

  get id() { return this.#id; }
  get customerId() { return this.#customerId; }
  get currency() { return this.#currency; }
  get lines() { return this.#lines; }
  get shippingAddress() { return this.#shippingAddress; }
  get placedAt() { return this.#placedAt; }
  get status() { return this.#status; }
  get cancellationReason() { return this.#cancellationReason; }
  get paymentId() { return this.#paymentId; }
  get version() { return this.#version; }

  get total() {
    return this.#lines.reduce((sum, line) => sum.add(line.lineTotal), Money.zero(this.#currency));
  }

  // ---------- State transitions (all idempotent) ----------

  markInventoryReserved() {
    if (this.#status === AWAITING_PAYMENT || this.#status === CONFIRMED) return false;
    this.#assertStatus([PENDING], 'markInventoryReserved');
    this.#status = AWAITING_PAYMENT;
    return true;
  }

  markInventoryReservationFailed(reason, now = new Date()) {
    if (this.#status === CANCELLED) return false;
    this.#assertStatus([PENDING], 'markInventoryReservationFailed');
    this.#cancel(reason, now);
    return true;
  }

  markPaymentSucceeded(paymentId, now = new Date()) {
    if (this.#status === CONFIRMED && this.#paymentId === paymentId) return false;
    this.#assertStatus([AWAITING_PAYMENT], 'markPaymentSucceeded');
    this.#status = CONFIRMED;
    this.#paymentId = paymentId;
    this.#record('OrderConfirmed', {
      orderId: this.#id,
      customerId: this.#customerId,
      paymentId,
      totalAmount: this.total.amountMinor,
      currency: this.#currency,
    }, now);
    return true;
  }

  markPaymentFailed(reason) {
    if (this.#status === CANCELLING || this.#status === CANCELLED) return false;
    this.#assertStatus([AWAITING_PAYMENT], 'markPaymentFailed');
    this.#status = CANCELLING;
    this.#cancellationReason = reason;
    return true;
  }

  markInventoryReleased(now = new Date()) {
    if (this.#status === CANCELLED) return false;
    this.#assertStatus([CANCELLING], 'markInventoryReleased');
    this.#cancel(this.#cancellationReason, now);
    return true;
  }

  pullDomainEvents() {
    const events = this.#pendingEvents;
    this.#pendingEvents = [];
    return events;
  }

  #cancel(reason, now) {
    this.#status = CANCELLED;
    this.#cancellationReason = reason;
    this.#record('OrderCancelled', { orderId: this.#id, customerId: this.#customerId, reason }, now);
  }

  #assertStatus(allowed, action) {
    if (!allowed.includes(this.#status)) {
      throw new DomainError(
        'INVALID_STATE_TRANSITION',
        `cannot ${action} when order ${this.#id} is ${this.#status}`,
        { orderId: this.#id, status: this.#status, action },
      );
    }
  }

  #record(type, payload, now) {
    this.#pendingEvents.push({
      type,
      aggregateType: 'Order',
      aggregateId: this.#id,
      occurredAt: now.toISOString(),
      payload,
    });
  }
}
