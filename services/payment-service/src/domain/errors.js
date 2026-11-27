// Payments context-এর নিজস্ব error type (context independence — অন্য service থেকে import নয়)।
export class PaymentDomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PaymentDomainError';
    this.code = code;
    this.details = details;
  }
}
