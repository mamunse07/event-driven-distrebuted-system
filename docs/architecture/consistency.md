# ShopFlow: consistency, time and leadership (Part 26)

Owner: platform. Decision record: ADR-022. Measured in `labs/part-26/`.

## 1. Every data store: what it chooses under a partition (CAP) and in normal operation (PACELC)

PACELC: if there is a **P**artition, choose **A**vailability or **C**onsistency; **E**lse, choose
**L**atency or **C**onsistency. "C" here is linearizability: every read sees the latest acknowledged write.

| Store | Used for | Partition (P → A or C) | Normal (E → L or C) | Setting that decides it |
|---|---|---|---|---|
| PostgreSQL, one primary per service | orders, sagas, stock, payments, auth | **C**: the primary is the only writer; a pod cut off from it gets errors, never a different answer | **C** on the primary; a read replica (Part 27) is **L** (async, lagging) | single primary; managed failover with fencing of the old primary (Part 27.6) |
| MongoDB replica set (product, search) | catalogue, search index | product writes **C** (`w: majority`, transactions); product reads from the primary with readConcern `local`: a write not yet on a majority can be read, then rolled back by a failover | product **C**-leaning; search reads `secondaryPreferred` = **L** (may lag the primary) | `writeConcern`, `readConcern`, `readPreference` |
| Kafka (RF 3, `min.insync.replicas` 2, `acks=all`) | events | **C**: with 2 of 3 replicas gone, producers get errors (the outbox keeps the messages, Part 17); no unclean leader election (Kafka default since 0.11) | **C** for writes (acks after 2 replicas), consumers read only committed offsets | `acks`, `min.insync.replicas`, `unclean.leader.election.enable=false` |
| RabbitMQ quorum queues | commands | **C**: Raft; the minority side of a partition cannot accept or deliver (Part 9) | **C**; publisher confirms after a majority | quorum queues, confirms |
| Redis (cache) | product pages | **A**: fail open to the source (Part 21) | **L** | it is a cache: wrong only for ≤ TTL, never the source of truth |
| Redis (rate limiter) | gateway, login, checkout limits | **A**: each instance enforces its local share (Part 22) | **L** | limits are a protection, not a balance |

**Rule:** money and stock live only in **C** stores. Everything **A** or **L** is either derived (search,
read models, cache) or a protection (rate limits), and is allowed to be briefly wrong.

## 2. What the customer sees: consistency per read

| Read | Store / path | Guarantee | Typical staleness | Why acceptable |
|---|---|---|---|---|
| `POST /orders` → `GET /orders/{id}` | order-service primary | read-your-writes (same DB) | none | — |
| Order timeline | same transaction as the order (Part 19) | read-your-writes | none | — |
| Order status after payment | saga via Kafka + RabbitMQ | eventual | ~0.1–2 s; minutes during a PayFast outage | the API answers 202, the UI polls (Part 16) |
| Product page | Redis cache → MongoDB primary | write-through (Part 21); during a MongoDB outage up to 24 h old, marked degraded (Part 25) | ≤ TTL normally 0 (write-through) | checkout reprices (`/internal/prices`, primary) |
| Search results, stock badge in search | search-service read model, secondaries | eventual | consumer lag (Part 19) + replica lag | checkout decides stock in inventory-service, under a row lock |
| "In stock" on the product page | `inventory.stock-events` projection | eventual | consumer lag | a shown "in stock" can fail at checkout: `INSUFFICIENT_STOCK` (by design) |

The one place where eventual consistency could cost money — showing stock or price — is always re-checked
by a **C** decision at checkout.

## 3. Time

**Rules**
1. **Order with versions or sequences, never with timestamps** from different machines (Part 6, 17: outbox
   `seq`, aggregate `version`, Kafka offsets).
2. **Durations with a monotonic clock** (`performance.now()`, `process.hrtime`), not `Date.now()`: an NTP
   step can move wall time backwards.
3. **A decision that compares a timestamp written by one process with "now" on another needs a margin
   larger than the possible skew, and a guard that verifies the skew** (`createClockGuard`, ADR-022).
4. **Prefer relative times on the wire** (`x-timeout-ms`, Part 25.6) to absolute ones.

**Audit: every place where two clocks meet**

| Decision | Written by | Compared by | Margin | Guarded |
|---|---|---|---|---|
| Reservation expiry (inventory sweeper) | reserving pod | sweeper pod | TTL 20 min − (payment 15 + grace 1) = **4 min** | ✅ clock guard (lab: +5 min → 1 paying customer lost stock; guarded → 0) |
| Saga deadlines (order timeout scheduler) | saga step pod | scheduler pod | per step; the payment step's grace is 1 min | ✅ clock guard |
| Signing-key promotion (auth worker) | rotating pod | worker | `KEY_PUBLISH_BEFORE_USE` > verifier JWKS cache (Part 23.2) | ✅ clock guard |
| Reconciliation "older than" (payment worker) | API / worker pods | worker | `RECONCILE_AFTER_MS` > retry budget + timeouts (Part 18.3) | ✅ clock guard |
| JWT `exp`, `iat` | auth-service | every verifier | `clockTolerance` 5 s | NTP; tolerance |
| PayFast webhook timestamp | PayFast | payment API | 300 s tolerance | NTP; tolerance |
| Idempotency-key expiry, outbox purge | DB `now()` / one pod | same | hours/days | not needed: margins are days |

## 4. One writer at a time: leadership in ShopFlow

| What must run once | Mechanism | Fenced? (can a deposed holder still act?) |
|---|---|---|
| Outbox publisher, per service | **Part 27 default:** `pg_try_advisory_xact_lock` inside every batch's transaction (works behind PgBouncer). `leadership: 'session'` keeps the Part 26 design: every batch on the lock session, server-side `tcp_keepalives_*` + `tcp_user_timeout` | ✅ by construction since Part 27; ✅ since Part 26 on direct connections (Part 17: ❌, lab S1; session mode behind PgBouncer: ❌, Part 27 pool lab B) |
| Key promotion (auth) | **transaction-scoped** advisory lock, work in the same transaction | ✅ by construction |
| Migrations | session advisory lock (taken by polling `pg_try_advisory_lock` since Part 27), migrations on the same connection — needs a **direct** connection, not PgBouncer | ✅ by construction |
| Saga timeouts, reservation sweeper | no leader: rows claimed with `FOR UPDATE SKIP LOCKED` / decided under row locks | ✅ (no leader to depose) |
| (lab only, Part 21.5: a supplier price import) | Redis lease + **fencing token** checked by PostgreSQL | ✅ |
| Kafka partition leaders | controller + leader epoch (broker-side fencing) | ✅ |
| RabbitMQ quorum queue leader | Raft term | ✅ |

**Rule:** a lock is not enough. The **resource** must refuse a deposed holder: run the work on the
lock's own session or transaction, or carry a token the resource checks.
