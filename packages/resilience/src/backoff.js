/**
 * Exponential backoff with FULL JITTER (AWS Architecture Blog, "Exponential Backoff And Jitter"):
 *   delay = random(0, min(maxDelay, base * 2^(attempt-1)))
 * Jitter spreads retries of many clients over time, so they don't hit the
 * recovering service in synchronized waves (thundering herd, Part 25).
 */
export function backoffDelay(attempt, { baseDelayMs, maxDelayMs, random = Math.random }) {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.round(random() * ceiling);
}

/** Retry-After is either delta-seconds or an HTTP date. */
export function retryAfterMs(header, now = Date.now()) {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
