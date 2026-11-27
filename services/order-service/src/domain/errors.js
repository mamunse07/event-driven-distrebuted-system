export class DomainError extends Error {
  /**
   * @param {string} code    machine-readable, e.g. 'INVALID_MONEY'
   * @param {string} message human-readable
   * @param {object} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}
