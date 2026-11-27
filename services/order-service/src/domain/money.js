import { DomainError } from './errors.js';

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** Immutable money value. Amount is always in minor units (e.g. cents). */
export class Money {
  #amountMinor;
  #currency;

  constructor(amountMinor, currency) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
      throw new DomainError('INVALID_MONEY', `amountMinor must be a non-negative safe integer, got ${amountMinor}`);
    }
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new DomainError('INVALID_CURRENCY', `currency must be ISO 4217 (e.g. EUR), got ${currency}`);
    }
    this.#amountMinor = amountMinor;
    this.#currency = currency;
    Object.freeze(this);
  }

  static zero(currency) {
    return new Money(0, currency);
  }

  get amountMinor() {
    return this.#amountMinor;
  }

  get currency() {
    return this.#currency;
  }

  add(other) {
    this.#assertSameCurrency(other);
    return new Money(this.#amountMinor + other.amountMinor, this.#currency);
  }

  multiply(factor) {
    if (!Number.isSafeInteger(factor) || factor < 0) {
      throw new DomainError('INVALID_FACTOR', `factor must be a non-negative integer, got ${factor}`);
    }
    return new Money(this.#amountMinor * factor, this.#currency);
  }

  equals(other) {
    return other instanceof Money
      && other.amountMinor === this.#amountMinor
      && other.currency === this.#currency;
  }

  toJSON() {
    return { amountMinor: this.#amountMinor, currency: this.#currency };
  }

  #assertSameCurrency(other) {
    if (!(other instanceof Money)) {
      throw new DomainError('INVALID_MONEY', 'expected a Money instance');
    }
    if (other.currency !== this.#currency) {
      throw new DomainError('CURRENCY_MISMATCH', `cannot combine ${this.#currency} with ${other.currency}`);
    }
  }
}
