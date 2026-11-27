/** Errors raised by use cases (not business-rule violations — those are DomainError). */
export class ApplicationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ApplicationError';
    this.code = code;
    this.details = details;
  }
}

export const NotFound = (what) => new ApplicationError('NOT_FOUND', `${what} not found`);
