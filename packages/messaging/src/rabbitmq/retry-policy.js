/**
 * Delayed-retry policy for a consumer.
 *
 * delaysMs[i] is the base wait before attempt i+2 (the first attempt is the original delivery).
 * The list IS the backoff curve — explicit numbers are easier to review against the caller's
 * timeout than a formula (Part 10.3: the retry budget must fit inside the saga timeout).
 *
 * Jitter: the delay is drawn uniformly from [base × (1 − jitter), base].
 * Not full jitter (0..base): per-message TTLs in one wait queue expire only at the head,
 * so the spread inside a tier must stay small (head-of-line delay ≤ jitter × base).
 */
export function createRetryPolicy({ delaysMs, jitter = 0.2, random = Math.random }) {
  if (!Array.isArray(delaysMs) || delaysMs.length === 0) throw new Error('delaysMs must be a non-empty array');
  if (jitter < 0 || jitter > 0.5) throw new Error('jitter must be within [0, 0.5]');
  return {
    maxRetries: delaysMs.length,
    /** total worst-case time spent waiting, for comparing against the caller's timeout */
    budgetMs: delaysMs.reduce((a, b) => a + b, 0),
    /** @param {number} retry 1-based retry number */
    delayFor(retry) {
      const base = delaysMs[retry - 1];
      return Math.round(base * (1 - jitter * random()));
    },
    waitQueue: (queue, retry) => `${queue}.retry.${retry}`,
  };
}
