import { InventoryDomainError } from './errors.js';

function assertPositiveInt(value, field) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new InventoryDomainError('INVALID_QUANTITY', `${field} must be a positive integer, got ${value}`);
  }
}

export class StockItem {
  #sku;
  #onHand;
  #reservations; // Map<orderId, quantity>
  #version;

  constructor({ sku, onHand, reservations = [], version = 0 }) {
    if (typeof sku !== 'string' || sku === '') {
      throw new InventoryDomainError('INVALID_SKU', 'sku is required');
    }
    if (!Number.isInteger(onHand) || onHand < 0) {
      throw new InventoryDomainError('INVALID_ON_HAND', `onHand must be a non-negative integer, got ${onHand}`);
    }
    this.#sku = sku;
    this.#onHand = onHand;
    this.#reservations = new Map(reservations.map((r) => [r.orderId, r.quantity]));
    this.#version = version;
    this.#assertInvariants();
  }

  get sku() { return this.#sku; }
  get onHand() { return this.#onHand; }
  get version() { return this.#version; }

  get reserved() {
    let total = 0;
    for (const qty of this.#reservations.values()) total += qty;
    return total;
  }

  get available() {
    return this.#onHand - this.reserved;
  }

  hasReservation(orderId) {
    return this.#reservations.has(orderId);
  }

  canReserve(orderId, quantity) {
    if (this.#reservations.has(orderId)) return this.#reservations.get(orderId) === quantity;
    return this.available >= quantity;
  }

  /** Idempotent: একই order-এর একই quantity আবার এলে false (কোনো পরিবর্তন নেই)। */
  reserve(orderId, quantity) {
    assertPositiveInt(quantity, 'quantity');
    const existing = this.#reservations.get(orderId);
    if (existing !== undefined) {
      if (existing !== quantity) {
        throw new InventoryDomainError('RESERVATION_CONFLICT',
          `order ${orderId} already reserved ${existing} of ${this.#sku}, requested ${quantity}`);
      }
      return false;
    }
    if (this.available < quantity) {
      throw new InventoryDomainError('INSUFFICIENT_STOCK',
        `cannot reserve ${quantity} of ${this.#sku}; available ${this.available}`,
        { sku: this.#sku, requested: quantity, available: this.available });
    }
    this.#reservations.set(orderId, quantity);
    this.#assertInvariants();
    return true;
  }

  /** Idempotent: reservation না থাকলে false। */
  release(orderId) {
    return this.#reservations.delete(orderId);
  }

  /** Reservation চূড়ান্ত: on hand কমে, reservation মুছে যায়। */
  commit(orderId) {
    const quantity = this.#reservations.get(orderId);
    if (quantity === undefined) {
      throw new InventoryDomainError('RESERVATION_NOT_FOUND', `no reservation for order ${orderId} on ${this.#sku}`);
    }
    this.#reservations.delete(orderId);
    this.#onHand -= quantity;
    this.#assertInvariants();
    return true;
  }

  /** Ops adjustment: নতুন চালান (+) বা ক্ষতিগ্রস্ত পণ্য (−)। */
  adjust(delta) {
    if (!Number.isInteger(delta) || delta === 0) {
      throw new InventoryDomainError('INVALID_ADJUSTMENT', `delta must be a non-zero integer, got ${delta}`);
    }
    if (this.#onHand + delta < this.reserved) {
      throw new InventoryDomainError('ADJUSTMENT_BELOW_RESERVED',
        `cannot set onHand below reserved (${this.reserved}) for ${this.#sku}`);
    }
    this.#onHand += delta;
  }

  toSnapshot() {
    return {
      sku: this.#sku,
      onHand: this.#onHand,
      reservations: [...this.#reservations].map(([orderId, quantity]) => ({ orderId, quantity })),
      version: this.#version,
    };
  }

  #assertInvariants() {
    if (this.reserved > this.#onHand) {
      throw new InventoryDomainError('INVARIANT_VIOLATION', `reserved exceeds onHand for ${this.#sku}`);
    }
  }
}
