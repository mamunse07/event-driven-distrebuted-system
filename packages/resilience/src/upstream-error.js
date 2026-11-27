/** A failed call to another service. 503 at our edge, except DEADLINE_EXCEEDED → 504 (Part 25.6). */
export class UpstreamError extends Error {
  /**
   * @param {'UPSTREAM_TIMEOUT'|'UPSTREAM_UNAVAILABLE'|'UPSTREAM_ERROR'|'CIRCUIT_OPEN'|'BULKHEAD_FULL'|'DEADLINE_EXCEEDED'} code
   * @param {string} message
   * @param {{ retryable?: boolean, status?: number, retryAfterMs?: number, upstream?: string }} details
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.code = code;
    this.details = details;
  }
}
