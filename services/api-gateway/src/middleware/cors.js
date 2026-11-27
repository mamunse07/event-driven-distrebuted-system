import { problem } from './problem.js';

/**
 * Part 22.5 — CORS once, at the edge, from an allow-list of OUR front-ends. Never "*": CORS decides
 * which other websites' scripts may read our responses in a customer's browser.
 * Tokens travel in the Authorization header, not cookies → no Allow-Credentials needed.
 * CORS protects browsers only; it is not access control (curl ignores it) — that is 22.2's job.
 */
const ALLOW_HEADERS = 'authorization, content-type, idempotency-key, if-match, x-request-id, shopflow-client';   // + Part 36.5
const EXPOSE_HEADERS = 'location, etag, retry-after, x-request-id, idempotent-replayed, ratelimit-limit, ratelimit-remaining, ratelimit-reset, ratelimit, ratelimit-policy, deprecation, sunset, link';   // + Part 36.4

export function cors({ origins }) {
  const allowed = new Set(origins);
  return (req, res, next) => {
    const origin = req.get('origin');
    if (!origin) return next();                                        // not a browser cross-origin call
    if (!allowed.has(origin)) {
      if (req.method === 'OPTIONS') return problem(res, 403, 'CORS_ORIGIN_NOT_ALLOWED', `origin ${origin} is not allowed`);
      return next();                                                   // no CORS headers → the browser blocks the response
    }
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-expose-headers', EXPOSE_HEADERS);
    if (req.method === 'OPTIONS' && req.get('access-control-request-method')) {
      res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, OPTIONS');
      res.setHeader('access-control-allow-headers', ALLOW_HEADERS);
      res.setHeader('access-control-max-age', '600');
      return res.status(204).end();                                    // preflight answered here, never proxied
    }
    return next();
  };
}
