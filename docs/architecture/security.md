# ShopFlow security baseline (Part 24)

Owner: platform. Decision record: ADR-020. Checked in CI by `npm run check:security`
(`tools/security-lint.js` + `tools/secret-scan.js`) and by the tests listed below.

## 1. OWASP API Security Top 10 (2023) → ShopFlow

| # | Risk | ShopFlow control | Proven by | Known gap / owner |
|---|---|---|---|---|
| API1 | Broken Object Level Authorization (BOLA) | Lists are scoped by `principal.subject` in the query (`listMyOrders`); a single read loads the object and checks ownership in the **use case** (`getOrder`, `getOrderTimeline`), never only at the gateway. Someone else's id → **404**, not 403 (no existence oracle). Admin reads are an explicit role. | order-service `hides other customers' orders (BOLA → 404)` | Every new endpoint needs its own BOLA test: review checklist item. |
| API2 | Broken Authentication | ES256 only, `iss`/`aud`/`exp`/`iat`/`sub` **required**, 15 min tokens, rotating refresh tokens with reuse detection, login limits per e-mail and IP, argon2id. Tokens only in the `Authorization` header. | service-kit `security.test.js` (12 cases: alg none, HS256 confusion, foreign key, edited payload, expired, no `exp`, wrong aud/iss, unknown kid, token in query); auth-service tests | No MFA (ADR-019 revisit trigger). |
| API3 | Broken Object Property Level Authorization (mass assignment, over-exposure) | Zod `.strict()` request schemas: unknown fields → 400. Server-owned fields (`status`, `customerId`, prices, `roles`, `id`, `version`) never come from the body. Responses are built field by field (no `res.json(row)`). | order-service, product-service, auth-service mass-assignment tests | — |
| API4 | Unrestricted Resource Consumption | Gateway: per-route `maxBodyBytes`, timeouts, rate limits per user (600/min) and per IP (120/min). Services: `express.json({ limit })` 8–256 kB. Paging limits (max 100). Login hashing bounded by the login limiter. | gateway tests (Part 22), auth-service 429 test | Per-tenant quotas: none (single tenant). |
| API5 | Broken Function Level Authorization | `requireRole` / `requireScope` per route; `/internal/*` never routed by the gateway; route table is an allow-list (unknown path → 404 at the edge). | gateway route tests, product-service `/internal/prices` scope test | — |
| API6 | Unrestricted Access to Sensitive Business Flows | Checkout: 3 per customer per window (card testing, stock hoarding), idempotency key, reservation TTL. Registration: rate-limited at the gateway. | order-service `4th checkout → 429` | Bot detection / CAPTCHA: not built; revisit on fraud signal. |
| API7 | Server-Side Request Forgery | **No endpoint fetches a URL supplied by a client.** Outbound targets are configuration (PSP base URL, JWKS URL), validated at startup. Rule for the future: allow-list of hosts, block private/link-local ranges after DNS resolution, no redirects. | `grep fetch(` review; ADR-020 | Image import from URL (a likely future feature) must go through this rule. |
| API8 | Security Misconfiguration | Gateway: HSTS (1 y, subdomains), CSP `default-src 'none'; frame-ancestors 'none'`, `nosniff`, `Cache-Control: no-store` on authenticated routes, no `x-powered-by`; Problem Details without stack traces; TLS terminates at the ingress (Part 34). | gateway `Part 24.8 security headers at the edge` | TLS between services: mesh mTLS (Part 33). |
| API9 | Improper Inventory Management | One versioned route table (`/api/v1`) at the gateway; `/internal/*` unreachable from outside; deprecated routes carry `Deprecation`/`Sunset` headers (Part 22). OpenAPI: order-service only (`docs/api`). | gateway route tests, `contracts:check` | OpenAPI for the other public services. |
| API10 | Unsafe Consumption of APIs | PSP webhooks: HMAC-SHA256 over the raw body, signed timestamp with 300 s tolerance, constant-time compare, idempotent by event id. Incoming event payloads are validated against JSON Schema (Part 14) before use. | payment-service webhook tests (Part 17–18) | The PSP adapter is still a fake: the real one must validate every PSP response (Zod) and set timeouts; circuit breaker in Part 25. |

Static checks (CI, Part 24.2 / 24.9):
- `tools/security-lint.js` — SQL built with `${}` in a template literal, `$where`, `eval`/`new Function`, TLS verification off, `decodeJwt` (decoding is not verifying). An accepted exception needs `// security-ok: <RULE> <reason>` on the line or the line above.
- `tools/secret-scan.js` — PEM private keys, AWS keys, ShopFlow token shapes (`cs_`, `rt_`, `whsec_`), committed `.env` files, literal values assigned to secret-like names. Reviewed false positives: `// secret-scan: allow`.

## 2. Secrets inventory

| Secret | Used by | Where it lives (local / production) | Rotation | Blast radius if leaked |
|---|---|---|---|---|
| PostgreSQL passwords (one role per service) | each service | `.env` (dev values only) / secret store → env (Part 32, 34) | 90 days; two-user swap, no downtime | one service's data |
| `AUTH_KEY_ENCRYPTION_KEY` (32 bytes) | auth-service | `.env` / secret store; never in the DB | yearly, or on suspicion: re-encrypt keys, then retire the old KEK | with a DB dump: token forgery → rotate signing keys at once |
| `PAYMENT_TOKEN_KEY` (32 bytes) | order-service API + worker (same key) | `.env` / secret store; never in the DB | yearly: re-seal in-flight sagas (they live ≤ 16 min), exercise 28.3.2 | with a DB dump: in-flight PSP tokens (≤ 16 min old) |
| JWT signing keys (ES256) | auth-service | DB, encrypted with the KEK | 90 days, PENDING → ACTIVE → RETIRED (ADR-019) | token forgery until rotation |
| OAuth client secrets (`cs_…`) | order-service, … | secret store; DB holds SHA-256 only | 90 days, two active secrets per client during the swap | the service's scopes |
| PayFast API key, webhook secret (`whsec_…`) | payment-service | secret store | per PSP process; webhook secret: dual-secret window | refunds / forged webhooks |
| RabbitMQ, Kafka (SASL), Redis credentials | services | secret store | 90 days | message forgery / reading |

Rules:
1. Local development uses throw-away values that are **visibly fake** (`postgres`, `dev-only-…`); real values never enter git, images, logs or tickets.
2. A secret goes into a process through the environment or a mounted file — never a command-line argument (visible in `ps`).
3. Logs redact tokens, passwords, payment tokens, addresses and secrets (`service-kit` logger redact list; test in `security.test.js`).
4. A leaked secret is **rotated**, not deleted from git history first: history rewriting does not reach clones and caches.
