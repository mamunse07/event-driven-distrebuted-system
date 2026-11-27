# ShopFlow resilience policy (Part 25)

Owner: platform. Decision record: ADR-021. Code: `@shopflow/resilience` (client, retry budget, deadlines,
load shedding, circuit), used by api-gateway, order-service and payment-service.

## 1. The rules

1. **Every call has a timeout, and every request has a deadline.** The edge sets the deadline; every hop
   passes on what is left (`x-timeout-ms`, relative milliseconds). A service never waits longer than its
   caller will.
2. **Retry at one layer only**: the hop next to the failing dependency (Part 7.4). Only idempotent calls
   (GET/PUT/DELETE, or POST with an `Idempotency-Key`), only retryable failures, with full-jitter backoff.
3. **Retries are budgeted**: at most 10 % extra load per upstream per 10 s (plus 5/s), whatever the
   per-call limit says. Lab A: a fully-down leaf saw 1.11× its load instead of 3× (one retrying layer) or
   27× (three).
4. **Fail fast when a dependency is known-bad** (circuit breaker), and **when we are full** (bulkhead,
   load shedding). A fast 503 + `Retry-After` is better than a slow anything.
5. **Do not start work that cannot finish in time.** A request whose deadline has passed is refused with
   504 before it touches the database.
6. **Degrade where the business allows it, fail where it does not** (§3).
7. **Health checks are never shed and never depend on other services** (Part 5): an overloaded pod is busy,
   not dead.

## 2. Budgets per hop (defaults)

| Hop | Timeout per attempt | Total (deadline) | Attempts | Retry budget | Breaker | Concurrency limit |
|---|---|---|---|---|---|---|
| Client → gateway | — | client's own | client: only on 503 + `Retry-After`, with jitter | — | — | gateway rate limits (Part 22) |
| Gateway → service (checkout) | 2 000 ms | 2 000 ms; sends `x-timeout-ms: 1900` | 1 (gateway never retries) | — | — | 256 in flight per upstream (200 sockets + 56 waiting) |
| Gateway → service (other routes) | 5 000 ms | 5 000 ms; sends `x-timeout-ms: 4900` | 1 | — | — | same |
| order-service (inbound) | — | `x-timeout-ms`, capped at 10 s; 5 s if absent | — | — | — | 64 in flight; event-loop p99 ≥ 250 ms → shed |
| order-service → product-service | 300 ms | min(700 ms, caller's remaining) | 2 | 10 % | 50 % of ≥ 10 calls in **3 s**, 5 s open | 20 concurrent + 40 queued |
| order-service → auth-service (token) | 2 000 ms | cached 5 min, single-flight | 1 | — | — | — |
| payment-service → PayFast | 10 000 ms | message retries 1 s, 5 s, 30 s, 120 s (Part 10) | 1 per delivery | — | 50 % of ≥ 10 calls in 10 s, 5 s open | RabbitMQ prefetch |
| any service → PostgreSQL | `statement_timeout` 5 s | pool wait 2 s | — | — | — | pool size (Part 27) |
| any service → Redis (cache, limiter) | 50 ms (cache) | — | — | — | — | fail open (Part 21) |
| product-service → MongoDB | server selection 3 s | — | — | — | — | driver pool |

The checkout chain adds up: gateway 2 000 ms ⊇ order-service 1 900 ms ⊇ product-service ≤ 700 ms
(2 × 300 ms + backoff) ⊇ the rest of checkout (PostgreSQL, ~10 ms at normal load).

## 3. Degradation matrix

| Dependency down | What still works | What fails, and how | Why that choice |
|---|---|---|---|
| product-service | browsing via search (own read model, Part 19), order history | checkout: 503 + `Retry-After` within ≤ 700 ms, circuit open in ~2 s | prices must be current; no fallback for money |
| MongoDB (catalogue) | product pages cached in the last 24 h (`x-shopflow-degraded: stale-catalog`, `no-store`) | uncached pages: 503 `DATABASE_UNAVAILABLE`; admin edits: 503 | a stale page cannot charge a wrong price: checkout reprices (Part 23.5) |
| Redis (cache) | everything, slower (Part 21: fail open) | — | the cache is an optimisation |
| Redis (rate limiter) | everything; limits per instance (Part 22) | — | availability over exact limits |
| PayFast | checkout accepts orders (async payment, Part 16) | payments wait: circuit open, message retries, saga timeout 15 min, reconciliation | the saga already models "payment pending" |
| Kafka | the API (outbox, Part 17) | read models, search, notifications lag | events are stored and published later |
| auth-service | requests with valid tokens (local JWKS cache, Part 23) | login, refresh; new service tokens after the 5-min cache | short outage invisible to most users |

## 4. Known gaps

- `statement_timeout` is a fixed 5 s; it does not yet follow the request deadline (a checkout query may
  run up to 3 s after the caller gave up). Per-transaction `SET LOCAL statement_timeout` from
  `req.deadline`: Part 27 (connection pooling).
- Only order-service sheds load and honours deadlines among the services; product-, search- and
  inventory-service follow when they get their own load tests.
- Load-shedding limits come from a load test on a 2-core box (lab D). Production limits come from the
  production-sized load test (Part 27/30) and are tuned from the `shed` metrics (Part 29).
- Chaos experiments run in the lab against one process. In staging: Chaos Mesh / Litmus, same structure
  (`tools/chaos-experiment.js`), GameDays (Part 30).
