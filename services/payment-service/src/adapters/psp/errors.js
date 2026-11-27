/**
 * The PSP port's two error kinds. The difference is the whole of Part 10.7:
 *
 *  PspUnavailableError — network error, timeout, 5xx, 429. The OUTCOME IS UNKNOWN:
 *    the provider may have charged the card and only the response got lost.
 *    → transient; retry with the SAME idempotency key, never a new one.
 *  PspIdempotencyConflictError — same key, different request (amount changed).
 *    → never retry; a human looks at it.
 */
export class PspUnavailableError extends Error {
  constructor(message, { cause } = {}) { super(message, { cause }); this.name = 'PspUnavailableError'; }
}
export class PspIdempotencyConflictError extends Error {
  constructor(message) { super(message); this.name = 'PspIdempotencyConflictError'; }
}
