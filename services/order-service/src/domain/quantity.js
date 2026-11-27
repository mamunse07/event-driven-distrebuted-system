import { DomainError } from './errors.js';

export const MAX_QUANTITY_PER_LINE = 100;

export class Quantity {
  #value;

  constructor(value) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_QUANTITY_PER_LINE) {
      throw new DomainError(
        'INVALID_QUANTITY',
        `quantity must be an integer between 1 and ${MAX_QUANTITY_PER_LINE}, got ${value}`,
      );
    }
    this.#value = value;
    Object.freeze(this);
  }

  get value() {
    return this.#value;
  }
}
