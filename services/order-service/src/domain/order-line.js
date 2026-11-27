import { DomainError } from './errors.js';
import { Money } from './money.js';
import { Sku } from './sku.js';
import { Quantity } from './quantity.js';

/**
 * Order-এর একটি line। Product name ও unit price হলো order-এর সময়ের SNAPSHOT —
 * পরে catalog-এ দাম বদলালেও এই order-এর দাম বদলাবে না।
 */
export class OrderLine {
  #sku;
  #productName;
  #unitPrice;
  #quantity;

  constructor({ sku, productName, unitPrice, quantity }) {
    if (!(sku instanceof Sku) || !(unitPrice instanceof Money) || !(quantity instanceof Quantity)) {
      throw new DomainError('INVALID_ORDER_LINE', 'sku, unitPrice and quantity must be value objects');
    }
    if (typeof productName !== 'string' || productName.trim() === '') {
      throw new DomainError('INVALID_ORDER_LINE', 'productName is required');
    }
    this.#sku = sku;
    this.#productName = productName;
    this.#unitPrice = unitPrice;
    this.#quantity = quantity;
    Object.freeze(this);
  }

  /** Convenience factory from primitives (e.g. after price lookup). */
  static of({ sku, productName, unitPriceMinor, currency, quantity }) {
    return new OrderLine({
      sku: new Sku(sku),
      productName,
      unitPrice: new Money(unitPriceMinor, currency),
      quantity: new Quantity(quantity),
    });
  }

  get sku() { return this.#sku; }
  get productName() { return this.#productName; }
  get unitPrice() { return this.#unitPrice; }
  get quantity() { return this.#quantity; }

  get lineTotal() {
    return this.#unitPrice.multiply(this.#quantity.value);
  }

  toJSON() {
    return {
      sku: this.#sku.value,
      productName: this.#productName,
      unitPrice: this.#unitPrice.amountMinor,
      currency: this.#unitPrice.currency,
      quantity: this.#quantity.value,
    };
  }
}
