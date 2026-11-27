/** Application errors carry a code; the HTTP layer maps codes to status (see adapters/http/app.js). */
export class AuthError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.details = details;
  }
}
