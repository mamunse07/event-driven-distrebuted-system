import { rateLimitHeaders } from '@shopflow/cache';
import { problem } from './problem.js';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * Body size at the edge. The gateway streams bodies (it never parses them — the PayFast webhook
 * must reach payment-service byte-for-byte for its HMAC), so the check is on Content-Length;
 * a body without one (chunked) is refused: every ShopFlow client knows its body length.
 */
export function bodyLimit({ defaultMax }) {
  return (req, res, next) => {
    if (!BODY_METHODS.has(req.method)) return next();
    const max = req.edge.route.maxBodyBytes ?? defaultMax;
    const length = req.get('content-length');
    if (length === undefined) {
      if (req.get('transfer-encoding')) return problem(res, 411, 'LENGTH_REQUIRED', 'send Content-Length');
      return next();                                                    // empty body
    }
    if (!/^\d+$/.test(length) || Number(length) > max) return problem(res, 413, 'PAYLOAD_TOO_LARGE', `max ${max} bytes`);
    return next();
  };
}

/**
 * Part 22.3 — two limiters: per user (sub) when authenticated, per client IP otherwise.
 * req.ip is trustworthy only because Express is told how many proxies are in front (TRUST_PROXY_HOPS);
 * a client-written X-Forwarded-For is ignored beyond that.
 */
export function edgeRateLimit({ userLimiter, anonymousLimiter }) {
  return async (req, res, next) => {
    if (req.edge.route.rateLimit === false) return next();
    const [limiter, id, policy] = req.principal
      ? [userLimiter, `user:${req.principal.subject}`, 'edge-user'] : [anonymousLimiter, `ip:${req.ip}`, 'edge-anonymous'];
    const r = await limiter.consume(id);
    // Part 36.4: draft-11 RateLimit-Policy / RateLimit (named), plus the deprecated RateLimit-Limit/-Remaining/-Reset.
    // An upstream's own policy (order-service "checkout") is APPENDED to these by the proxy, not overwritten.
    for (const [k, v] of Object.entries(rateLimitHeaders(limiter, r, { policy }))) res.setHeader(k, v);
    req.edge.rateLimit = { policy };
    if (r.allowed) return next();
    return problem(res, 429, 'TOO_MANY_REQUESTS', `limit ${limiter.limit} per minute`,
      { 'retry-after': String(Math.ceil(r.resetMs / 1000)) }, { 'violated-policies': [policy] });
  };
}
