// Inventory context-এর নিজস্ব error type — Ordering-এরটা import করা হয়নি (context independence)।
export class InventoryDomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InventoryDomainError';
    this.code = code;
    this.details = details;
  }
}
