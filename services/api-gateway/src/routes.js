/**
 * The gateway's whole knowledge of ShopFlow: WHICH public path goes to WHICH service, and the
 * edge policy for it. No business rules, no payload transformation, no orchestration — the
 * moment a route needs those, it belongs in a service (Part 1.5: a gateway must not become an ESB).
 *
 *   auth:  'public'   — no token needed; a token that IS sent must be valid
 *          'required' — valid token + one of `roles` (coarse-grained; ownership is the service's job)
 *          'none'     — callers that authenticate differently: PayFast (HMAC, Part 18), and the
 *                       credential endpoints themselves (Part 23); no Authorization header forwarded
 *   rewrite: public path → upstream path (the /api/v1 prefix exists only at the edge)
 *   timeoutMs: overrides UPSTREAM_TIMEOUT_MS
 *   rateLimit: false to exempt (webhooks: limited by signature and body size instead)
 *   maxBodyBytes: overrides MAX_BODY_BYTES
 *   deprecation: { at: Date, sunset: Date, successor: string } → RFC 9745 / RFC 8594 headers (22.6)
 */
const v1 = (path) => path.replace(/^\/api\/v1/, '');

export function shopflowRoutes(config) {
  return [
    { id: 'products.read', methods: ['GET'], match: /^\/api\/v1\/products(\/[^/]+)?$/, upstream: 'product', auth: 'public', rewrite: v1 },
    { id: 'products.admin', methods: ['GET', 'POST', 'PATCH'], match: /^\/api\/v1\/admin\/products(\/.*)?$/, upstream: 'product', auth: 'required', roles: ['admin'], rewrite: v1 },
    { id: 'search', methods: ['GET'], match: /^\/api\/v1\/search$/, upstream: 'search', auth: 'public', rewrite: v1 },
    { id: 'orders.checkout', methods: ['POST'], match: /^\/api\/v1\/orders$/, upstream: 'order', auth: 'required', roles: ['customer'], rewrite: v1, timeoutMs: config.CHECKOUT_TIMEOUT_MS, maxBodyBytes: 32 * 1_024 },
    // Part 23 (Exercise 22.2.1): "my orders" is a customer list — admins have none; one order is customer or admin
    { id: 'orders.list', methods: ['GET'], match: /^\/api\/v1\/orders$/, upstream: 'order', auth: 'required', roles: ['customer'], rewrite: v1 },
    { id: 'orders.read', methods: ['GET'], match: /^\/api\/v1\/orders\/[^/]+(\/timeline)?$/, upstream: 'order', auth: 'required', roles: ['customer', 'admin'], rewrite: v1 },
    { id: 'inventory.admin', methods: ['GET', 'POST'], match: /^\/api\/v1\/admin\/inventory\/[^/]+(\/adjustments)?$/, upstream: 'inventory', auth: 'required', roles: ['ops', 'admin'], rewrite: v1 },
    // Part 23 — auth-service. Login, register and refresh are 'none', not 'public': a client often still
    // attaches its EXPIRED access token when it refreshes; the edge must not reject that request.
    { id: 'auth.register', methods: ['POST'], match: /^\/api\/v1\/auth\/register$/, upstream: 'auth', auth: 'none', rewrite: v1, maxBodyBytes: 8 * 1_024 },
    { id: 'auth.login', methods: ['POST'], match: /^\/api\/v1\/auth\/login$/, upstream: 'auth', auth: 'none', rewrite: v1, maxBodyBytes: 8 * 1_024 },
    { id: 'auth.refresh', methods: ['POST'], match: /^\/api\/v1\/auth\/refresh$/, upstream: 'auth', auth: 'none', rewrite: v1, maxBodyBytes: 8 * 1_024 },
    { id: 'auth.logout', methods: ['POST'], match: /^\/api\/v1\/auth\/logout$/, upstream: 'auth', auth: 'required', roles: ['customer', 'ops', 'admin'], rewrite: v1, maxBodyBytes: 8 * 1_024 },
    // NOT routed, on purpose: /.well-known/jwks.json and /oauth/token (internal), /internal/* (service-to-service)
    { id: 'payfast.webhook', methods: ['POST'], match: /^\/api\/v1\/payments\/webhooks\/payfast$/, upstream: 'payment', auth: 'none', rewrite: (p) => p.replace(/^\/api\/v1\/payments/, ''), rateLimit: false, maxBodyBytes: 64 * 1_024 },
  ];
}

/** First route whose path AND method match; `pathOnly` tells 405 from 404. */
export function matchRoute(routes, method, path) {
  let pathOnly = null;
  for (const r of routes) {
    if (!r.match.test(path)) continue;
    if (r.methods.includes(method) || (method === 'HEAD' && r.methods.includes('GET'))) return { route: r };
    pathOnly ??= r;
  }
  return { route: null, allowed: pathOnly ? routes.filter((r) => r.match.test(path)).flatMap((r) => r.methods) : null };
}
