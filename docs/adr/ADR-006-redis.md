# ADR-006: Redis — a fail-open cache and rate limiter, never a source of truth

- **Status:** Accepted — Part 21 (number reserved in the Part 0 roadmap)
- **Deciders:** platform, storefront, checkout
- **Related:** ADR-008 (read models), ADR-018 (idempotency keys stay in PostgreSQL), ADR-017 (outbox leader uses PostgreSQL), `labs/part-21/`

## Context

- NFR-3 (Part 4) asks for 200 ms product-page reads under flash-sale traffic.
- The Part 0 plan listed four Redis uses: cache, rate limit, idempotency, lock. Part 18 already removed one:
  idempotency keys stay with the effect in PostgreSQL (ADR-018).
- This ADR decides the other three, the client, and what happens when Redis is slow, full or gone.

## What the labs showed (Redis 7.0, PostgreSQL 16, one host)

| Question | Measured |
|---|---|
| Is Redis faster than the database? | PK read 0.14 ms vs Redis hit 0.07 ms: little gain. A product page with joins 0.38 ms vs 0.07 ms. On one host the gain is small; it grows with query cost, network distance and load. |
| Database load | 20 000 Zipf page views, TTL 60 s: 4 215 database queries instead of 20 000 (79 % hits; every first view misses) |
| Staleness under writes (slow loads) | delete-on-write 8.1 % stale reads; set-on-write without version 1.5 %; set-on-write with version compare-and-set **0 %** |
| Stampede (400 requests, one expired hot key, 100 ms rebuild) | naive 400 queries, p50 312 ms; single-flight 4 queries; stale-while-revalidate **1 query, p50 19 ms** |
| Rate limiting | fixed window lets 200 through within 20 ms at a boundary (limit 100); sliding window 101. GET→compare→INCR let 200 of 200 through (limit 50); atomic Lua 50 |
| Locks | Redis lease 200 ms, holder paused up to 400 ms: two holders in 18–26 of 50 rounds, lost updates in 18–20; fencing token → 0 lost updates; PostgreSQL advisory lock → 0 and 0 |
| Memory full (16 MB) | allkeys-lru kept 48/50 hot pages, but only 42/200 limiter counters; volatile-ttl kept 7/50 hot pages; noeviction failed 6 431 writes |

## Decision

1. **Redis is an optimisation, never a dependency.**
   - Every call has a 50 ms budget, and offline commands fail at once (`disableOfflineQueue`).
   - The cache falls back to the source; the rate limiter **fails open**.
   - Redis is not part of readiness: a Redis outage makes ShopFlow slower, never unavailable.
2. **Cache: product pages only** (`cache:product:{id}`, product-service).
   - Cache-aside, soft TTL 5 min ± 10 % jitter, stale-while-revalidate for 60 s more.
   - In-process single-flight; the background refresh is guarded by a Redis NX lock.
   - Negative cache 30 s.
   - **Write-through after commit with the product version.** A Lua compare-and-set never replaces a newer version with an older one.
   - Admin reads and **checkout prices are not cached**: what a customer pays comes from the source of truth.
3. **Rate limit: checkout per customer** (`rl:order:checkout:{customerId}:{window}`, order-service).
   - Default 10 per 10 min, sliding-window counter in one Lua script.
   - 429 + `Retry-After`; fail-open.
   - It stops card testing (bots pushing stolen cards through `POST /orders`).
4. **No Redis locks for correctness.**
   - Mutual exclusion that protects data uses PostgreSQL: row locks, `SKIP LOCKED`, advisory locks (outbox leader, Part 17), version checks.
   - A Redis lock is acceptable only for **efficiency** (the cache refresh lock: two refreshes are wasteful, not wrong).
   - Where a lease is unavoidable, the storage must check a fencing token.
5. **No idempotency keys and no business state in Redis** (ADR-018).
6. **One Redis (`maxmemory-policy allkeys-lru`) for cache and checkout limiter.**
   - An evicted limiter counter means the limiter forgets a customer, the same as fail-open. That is acceptable for this limiter.
   - Gateway limits that are a security control (Part 22) get their own Redis with `noeviction`.
7. **Client: `redis` (node-redis 5)**, not `ioredis` as listed in Part 0.
   - Redis recommends node-redis for new projects; ioredis stays maintained. The Part 18 lab already used node-redis.

## Consequences

- ✅ Product pages: database load drops with the hit ratio; a hot key's expiry costs one query, not one per request.
- ✅ A price change is visible on the next read (write-through), not after the TTL.
- ✅ Card-testing bursts are cut at 10 checkouts per customer per 10 min.
- ❌ If the write-through fails (Redis briefly down after the commit), the page can be stale until the soft TTL plus the stale window: at most ~6.5 min.
  Checkout still charges the right price.
- ❌ Per-instance single-flight: N instances can load a cold key N times at once (lab: 4). Stale-while-revalidate covers hot keys after their first load.
- ❌ Fail-open means: during a Redis outage there is no checkout limit, and product pages hit MongoDB at full rate.
  Product-service must survive that load (Part 25, load test).
- ❌ Idempotent retries count against the checkout limit (the limiter runs before the key is checked).
  At 10 per 10 min this is generous; documented in the OpenAPI 429 response.

## Keyspace (replaces Part 0 §8.3)

| Key | Owner | Purpose | TTL |
|---|---|---|---|
| `cache:product:{id}` | product-service | product page (JSON: value, version, soft expiry) | 5 min ± 10 % + 60 s stale |
| `cache:product:{id}:refresh` | product-service | one background refresh at a time | 5 s |
| `rl:order:checkout:{customerId}:{window}` | order-service | checkout limit | 2 windows |
| ~~`idem:order:{key}`~~ | — | removed by ADR-018 | — |
| ~~`lock:outbox:{service}`~~ | — | never used: PostgreSQL advisory lock (ADR-017) | — |

## When to revisit

- **Gateway rate limits** (Part 22): a separate Redis with `noeviction`; decide fail-open vs fail-closed per limit.
- **Cache hit ratio < 80 %** for product pages, or MongoDB CPU still high: cache list pages, or put a CDN in front (`cache-control` is already set).
- **Several regions** (Part 37): a per-region Redis; write-through then needs the event stream, not a direct call.
