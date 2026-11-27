import { DomainError } from './errors.js';

const SKU_PATTERN = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const MAX_LENGTH = 64;

export class Sku {
  #value;

  constructor(value) {
    if (typeof value !== 'string' || value.length > MAX_LENGTH || !SKU_PATTERN.test(value)) {
      throw new DomainError('INVALID_SKU', `invalid SKU: ${value}`);
    }
    this.#value = value;
    Object.freeze(this);
  }

  get value() {
    return this.#value;
  }

  equals(other) {
    return other instanceof Sku && other.value === this.#value;
  }

  toString() {
    return this.#value;
  }
}
