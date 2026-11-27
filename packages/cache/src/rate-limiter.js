import { withTimeout } from './redis.js';

/**
 * Sliding-window-counter rate limiter (Part 21.4). Two fixed-window counters per id — the current
 * window and the previous one — and an estimate: previous × (overlap fraction) + current.
 * Accurate to a few percent, O(1) memory per id, and atomic: check + increment run as ONE Lua
 * script, so concurrent requests cannot all read "9 of 10" and all pass (see the lab).
 *
 * Window index comes from the caller's clock: instances whose clocks differ by a few ms disagree
 * about which window a request at the boundary belongs to — harmless at second/minute windows.
 */
const SLIDING_WINDOW = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local prev = tonumber(redis.call('GET', KEYS[2]) or '0')
local limit = tonumber(ARGV[1])
local estimate = math.floor(prev * tonumber(ARGV[3])) + cur
if estimate >= limit then return {0, estimate} end
redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[2] * 2)
return {1, estimate + 1}`;

/**
 * When Redis is unreachable:
 *   failOpen: true   → allow (the request is more valuable than the limit)
 *   failOpen: false  → refuse
 *   localLimit: n    → (Part 22) a per-INSTANCE fixed window of n per window instead: roughly the
 *                      global limit / number of instances. Imprecise, but neither open nor closed.
 */
export function createRateLimiter({
  redis, name, limit, windowMs, failOpen = true, localLimit = null, timeoutMs = 50, logger, now = () => Date.now(),
}) {
  const stats = { allowed: 0, limited: 0, errors: 0 };
  const local = new Map();                                        // `${id}:${window}` → count (fallback only)
  function consumeLocally(id, t) {
    const window = Math.floor(t / windowMs);
    if (local.size > 50_000) local.clear();                       // bounded memory; a reset is harmless here
    const key = `${id}:${window}`;
    const n = (local.get(key) ?? 0) + 1;
    local.set(key, n);
    return { allowed: n <= localLimit, remaining: Math.max(0, localLimit - n), resetMs: windowMs - (t - window * windowMs), degraded: true };
  }
  return {
    name, limit, windowMs,
    stats: () => ({ ...stats }),

    /** @returns {Promise<{ allowed: boolean, remaining: number, resetMs: number, degraded?: boolean }>} */
    async consume(id) {
      const t = now();
      const window = Math.floor(t / windowMs);
      const intoWindow = t - window * windowMs;
      const overlap = 1 - intoWindow / windowMs;                    // share of the previous window still "inside"
      try {
        const [ok, count] = await withTimeout(redis.client.eval(SLIDING_WINDOW, {
          keys: [`rl:${name}:${id}:${window}`, `rl:${name}:${id}:${window - 1}`],
          arguments: [String(limit), String(windowMs), overlap.toFixed(4)],
        }), timeoutMs);
        const result = { allowed: ok === 1, remaining: Math.max(0, limit - count), resetMs: windowMs - intoWindow };
        stats[result.allowed ? 'allowed' : 'limited'] += 1;
        return result;
      } catch (err) {
        stats.errors += 1;
        logger?.debug?.({ err: err.message, limiter: name }, 'rate limiter unavailable');
        if (localLimit != null) return consumeLocally(id, t);
        return { allowed: failOpen, remaining: 0, resetMs: windowMs, degraded: true };
      }
    },
  };
}

/**
 * Part 36.4 — the rate limit as part of the API contract, in the IETF draft's CURRENT form
 * (draft-ietf-httpapi-ratelimit-headers-11): named policies, so two limits on one request (the gateway's
 * per-user limit and order-service's checkout limit) are both visible instead of overwriting each other.
 *
 *   RateLimit-Policy: "checkout";q=10;w=600       the quota: 10 per 600 s (stable)
 *   RateLimit:        "checkout";r=3;t=420         remaining now, and seconds until the window moves on
 *
 * Until Part 36 ShopFlow sent the older draft's RateLimit-Limit / -Remaining / -Reset. They are still sent
 * (expand-and-contract, Part 36.6), deprecated, with a sunset in docs/api (`x-sunset`); `legacy: false`
 * stops them.
 */
export function rateLimitHeaders(limiter, result, { policy = limiter.name, legacy = true } = {}) {
  const windowS = Math.ceil(limiter.windowMs / 1000);
  const resetS = Math.ceil(result.resetMs / 1000);
  const headers = {
    'ratelimit-policy': `"${policy}";q=${limiter.limit};w=${windowS}`,
    ratelimit: `"${policy}";r=${result.remaining};t=${resetS}`,
  };
  if (legacy) {
    headers['ratelimit-limit'] = String(limiter.limit);
    headers['ratelimit-remaining'] = String(result.remaining);
    headers['ratelimit-reset'] = String(resetS);
  }
  return headers;
}

/** Appends a structured-field list item to a header that may already hold another policy's item. */
export function appendListHeader(res, name, value) {
  const current = res.getHeader(name);
  res.setHeader(name, current ? `${current}, ${value}` : value);
}

/** RFC 9457 body of a 429, with the draft's `violated-policies` member. */
export const quotaExceeded = (policy, detail) => ({
  type: 'https://shopflow.example/problems/too-many-requests', title: 'TOO_MANY_REQUESTS', status: 429, detail,
  'violated-policies': [policy],
});

/**
 * Express middleware. 429 + Retry-After + RateLimit headers.
 * `keyOf(req)` returns the id to limit (customer id, API key, IP) or null to skip.
 * A degraded limiter (Redis down) sends no RateLimit headers: it does not know the real remaining quota.
 */
export function rateLimit({ limiter, keyOf, policy = limiter.name, legacy = true }) {
  return async function rateLimitMiddleware(req, res, next) {
    const id = keyOf(req);
    if (!id) return next();
    const r = await limiter.consume(id);
    if (!r.degraded) {
      for (const [k, v] of Object.entries(rateLimitHeaders(limiter, r, { policy, legacy }))) {
        if (k === 'ratelimit' || k === 'ratelimit-policy') appendListHeader(res, k, v); else res.setHeader(k, v);
      }
    }
    if (r.allowed) return next();
    res.set('Retry-After', String(Math.ceil(r.resetMs / 1000)));
    return res.status(429).type('application/problem+json').json({
      ...quotaExceeded(policy, `limit ${limiter.limit} per ${limiter.windowMs / 1000} s`),
      instance: req.originalUrl, requestId: req.context?.requestId,
    });
  };
}
