import { DomainError } from './errors.js';

const COUNTRY_PATTERN = /^[A-Z]{2}$/;
// Country-specific postal code rules. Extend as markets are added.
const POSTAL_CODE_PATTERNS = {
  DE: /^\d{5}$/,
  AT: /^\d{4}$/,
  NL: /^\d{4} ?[A-Z]{2}$/,
};

function requiredText(value, field, max = 200) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new DomainError('INVALID_ADDRESS', `${field} is required (max ${max} characters)`, { field });
  }
  return value.trim();
}

/** Value object: the delivery address, snapshotted on the order. */
export class ShippingAddress {
  #recipientName;
  #line1;
  #line2;
  #postalCode;
  #city;
  #countryCode;

  constructor({ recipientName, line1, line2 = null, postalCode, city, countryCode }) {
    this.#recipientName = requiredText(recipientName, 'recipientName');
    this.#line1 = requiredText(line1, 'line1');
    this.#line2 = line2 == null || line2 === '' ? null : requiredText(line2, 'line2');
    this.#city = requiredText(city, 'city', 100);
    if (typeof countryCode !== 'string' || !COUNTRY_PATTERN.test(countryCode)) {
      throw new DomainError('INVALID_ADDRESS', 'countryCode must be ISO 3166-1 alpha-2', { field: 'countryCode' });
    }
    this.#countryCode = countryCode;
    const postal = requiredText(postalCode, 'postalCode', 20);
    const pattern = POSTAL_CODE_PATTERNS[countryCode];
    if (pattern && !pattern.test(postal)) {
      throw new DomainError('INVALID_ADDRESS', `invalid postal code for ${countryCode}`, { field: 'postalCode' });
    }
    this.#postalCode = postal;
    Object.freeze(this);
  }

  get countryCode() { return this.#countryCode; }

  toJSON() {
    return {
      recipientName: this.#recipientName,
      line1: this.#line1,
      line2: this.#line2,
      postalCode: this.#postalCode,
      city: this.#city,
      countryCode: this.#countryCode,
    };
  }
}
