# ADR-017: Outbox publisher — polling with LISTEN/NOTIFY, one leader per service, seq order; CDC deferred

- **Status:** Accepted — Part 17
- **Deciders:** platform team (owner of `@shopflow/messaging`), every service team with an outbox
- **Related:** ADR-001 (Kafka + RabbitMQ), ADR-014 (consumer retries), ADR-016 (saga), Part 10 (inbox)

## Context

Since Part 5, every state change writes its messages to an `outbox` table in the same local transaction.
Until now nothing published them (Part 16 used a 20-line lab relay). Three PostgreSQL services
(order, inventory, payment) need a publisher. product-service has a MongoDB outbox.

Requirements:

- **No loss.** A committed message is eventually published.
- **Per-key order.** The events of one order arrive in the order they happened (ADR-014: consumers
  are order-sensitive).
- **Replicas.** Workers run with ≥ 2 replicas.
- **Latency.** Low enough that the checkout saga (4–5 hops) is not dominated by the relay.
- **Operability.** Backlog visible, poison messages do not block everything, old rows are cleaned up.

## Options

| | **A. Polling publisher, leader per service** | B. Polling, every replica active (`SKIP LOCKED`) | C. CDC: Debezium + outbox event router | D. CDC: own logical-decoding consumer |
|---|---|---|---|---|
| Per-key order | ✅ one publisher, `ORDER BY seq` (lab: 0 inversions) | ❌ lab: 50–180 out-of-order arrivals in 1 000 (3 runs) | ✅ commit order from the WAL | ✅ |
| Latency | ✅ NOTIFY: p50 2 ms, p99 5 ms (lab); poll is the fallback | same | low (ms–100 ms) | low |
| Throughput (DB side, lab) | ~29k rows/s at batch 200, ~53k at 1 000 | higher in theory | high | high |
| New infrastructure | none | none | Kafka Connect cluster (JVM), connector config, monitoring | a custom, critical component |
| Failure modes | leader failover ≤ 2 s; at-least-once | same + reordering | **an unread slot pins WAL** (lab: ~15 MB per 25k rows, unbounded); connector offsets; schema of the outbox table is a contract | same as C, built by us |
| Commands to RabbitMQ | ✅ same publisher | ✅ | ⚠️ needs a RabbitMQ sink or a second hop | ⚠️ |
| Database config | a trigger | none | `wal_level=logical`, replication slot, publication, a privileged user | same |

## Decision

**A.** `createOutboxRunners` in `@shopflow/messaging`, in every PostgreSQL service's worker:

1. **One active publisher per service** via `pg_try_advisory_lock(hashtext('outbox:<service>'))` on a
   dedicated session. Other replicas are hot standbys. The lock dies with the session, so failover is automatic.
2. **`ORDER BY seq`** (`BIGSERIAL`, migration `003_outbox_publisher.sql`). Not `created_at`: it is
   the transaction's start time, and the lab shows "Shipped before Confirmed". Not the UUIDv7 id:
   it comes from application clocks on several hosts.
   Rule: **one partition key = one aggregate = one row lock**, so same-key inserts are serialised and `seq` is their true order.
3. **At-least-once:** send, then mark `published_at` in the transaction holding the rows. A crash
   in between re-sends (test). Consumers deduplicate with the inbox.
4. **Wake-up:** `LISTEN outbox` + a statement trigger `pg_notify('outbox')` (delivered at commit),
   plus a 1 s poll as the guarantee. A notification that arrives during a batch is not lost (fixed during this Part).
5. **Failures:**
   - A transient error stops the batch at that row. Nothing behind it overtakes. Exponential backoff.
   - A permanent error parks the row (`failed_at`, `last_error`), alerts, and lets the rest flow.
     `requeueParkedOutbox` puts it back after a fix.
6. **Retention:** published rows kept 7 days, purged hourly in batches. Backlog (`pending`,
   `oldestPendingMs`, `parked`, `leader`) is shown on `/health/ready` and in `npm run outbox`.

## Consequences

- ✅ No new infrastructure. Order and failure behaviour are tested on real PostgreSQL (8 publisher
  tests). The Part 16 end-to-end lab now runs on the real publisher, with all 10 invariants holding.
- ✅ The same component publishes RabbitMQ commands and Kafka events.
- ❌ Throughput is bounded by one publisher per service. ShopFlow's peak (~330 commands/s + events,
  Part 4.3) is two orders of magnitude below the lab's database-side ceiling. Broker time per batch adds to it.
- ❌ Polling costs one short transaction per poll interval per service (~1/s) even when idle.
- ❌ A parked message breaks per-key order for its key. This is accepted: it is an incident, and blocking every key would be worse.
- ❌ **product-service (MongoDB) is not covered.** Its outbox still has no publisher. Exercise 17.7.2 (a change-stream
  or polling publisher with the same `transports`) is the planned path. Until then catalog events
  do not leave product-service in production. This is a known gap, recorded here.

## When to revisit

- **One service's outbox needs > ~5k msg/s sustained**, or the publisher lag SLO is breached at peak →
  partition the outbox by key hash with one leader per partition (keeps per-key order). Only then consider CDC.
- **A platform team runs Kafka Connect anyway** (for analytics CDC) → C becomes cheaper. Keep the
  outbox table shape, switch the relay. Consumers do not notice.
- **The polling load on the database becomes visible** (many services × replicas) → longer poll
  interval: NOTIFY carries the latency.
