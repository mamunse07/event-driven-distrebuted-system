/**
 * Deadline propagation (Part 25.6).
 *
 * The edge (api-gateway) knows how long the CLIENT will wait. Every hop passes the REMAINING time to
 * the next one in a header; every service turns it into a local absolute deadline on arrival, and:
 *   - refuses to start work whose deadline has already passed (504, before any DB call);
 *   - gives its own upstream calls only what is left (resilient client);
 *   - can abort in-flight work through req.deadlineSignal.
 *
 * Why RELATIVE milliseconds (like gRPC's grpc-timeout) and not an absolute timestamp: an absolute time
 * needs synchronised clocks on every machine (Part 26.5); a relative value only loses the network
 * transfer time of one hop, which errs on the safe side (the callee thinks it has slightly MORE time).
 */
export const TIMEOUT_HEADER = 'x-timeout-ms';

/** Parse a header value into milliseconds, or null when absent/invalid. Negative/zero = already expired. */
export function parseTimeoutHeader(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!/^-?\d{1,9}$/.test(String(value))) return null;
  return Number(value);
}

/**
 * Express middleware. `defaultMs`: budget when no header came (a direct call, a test, a job);
 * `maxMs`: cap on what a caller may ask for (a header is a request, not an order).
 */
export function deadline({ defaultMs = 10_000, maxMs = 30_000, now = Date.now } = {}) {
  return (req, res, next) => {
    const asked = parseTimeoutHeader(req.get(TIMEOUT_HEADER));
    const budget = asked === null ? defaultMs : Math.min(asked, maxMs);
    req.deadline = now() + budget;
    if (req.context) req.context.deadline = req.deadline;          // travels with requestId/correlationId
    if (budget <= 0) {
      res.status(504).type('application/problem+json').json({
        type: 'about:blank', title: 'DEADLINE_EXCEEDED', status: 504,
        detail: 'the caller had already given up before this request started', requestId: req.context?.requestId,
      });
      return;
    }
    // aborts when the deadline passes; handlers pass it to slow work (queries, upstream calls)
    req.deadlineSignal = AbortSignal.timeout(budget);
    next();
  };
}

export const remainingMs = (deadlineAt, now = Date.now()) => (deadlineAt == null ? Infinity : deadlineAt - now);
