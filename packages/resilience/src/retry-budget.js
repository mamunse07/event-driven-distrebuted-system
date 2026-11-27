/**
 * Retry budget (Part 25.6) — retries may add at most `ratio` extra load to an upstream, measured over
 * a sliding window, plus a small floor so a quiet client can still retry at all.
 *
 *   allowed retries in window = ratio × requests in window + minPerSecond × window seconds
 *
 * Per-request limits (maxAttempts = 3) bound ONE call; they do not bound the TOTAL: when an upstream
 * is fully down, every call retries and the upstream sees 3× its normal load exactly when it can least
 * take it. The budget turns that into ≈ (1 + ratio)×. When failures are rare, the budget is never
 * reached and retries work as before (Part 25 lab B).
 *
 * The same idea as Finagle's RetryBudget and Envoy's retry_budget. One budget per upstream, per
 * process: no coordination between instances is needed, because each instance only bounds its own
 * contribution.
 */
export function createRetryBudget({ ratio = 0.1, minPerSecond = 5, windowMs = 10_000, buckets = 10, now = Date.now } = {}) {
  if (!(ratio >= 0)) throw new Error('retry budget: ratio must be ≥ 0');
  const bucketMs = windowMs / buckets;
  const requests = new Array(buckets).fill(0);
  const retries = new Array(buckets).fill(0);
  let current = Math.floor(now() / bucketMs);

  function rotate() {
    const b = Math.floor(now() / bucketMs);
    // clear every bucket we skipped (at most all of them)
    for (let i = current + 1; i <= Math.min(b, current + buckets); i += 1) {
      requests[i % buckets] = 0;
      retries[i % buckets] = 0;
    }
    current = Math.max(current, b);
    return current % buckets;
  }
  const sum = (xs) => xs.reduce((a, x) => a + x, 0);
  const floor = minPerSecond * (windowMs / 1000);

  return {
    /** Count one original call (not a retry). */
    recordRequest() { requests[rotate()] += 1; },

    /** Ask for one retry. true = allowed and counted; false = budget exhausted, do not retry. */
    tryRetry() {
      const i = rotate();
      if (sum(retries) >= Math.floor(ratio * sum(requests) + floor)) return false;
      retries[i] += 1;
      return true;
    },

    snapshot() { rotate(); return { requests: sum(requests), retries: sum(retries), allowed: Math.floor(ratio * sum(requests) + floor) }; },
  };
}
