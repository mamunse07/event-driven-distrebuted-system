# ADR-022: Time and leadership — fenced outbox leader, clock-skew guard, consumers that follow the circuit

- **Status:** Accepted — Part 26. **Decision 1 amended by ADR-023 (Part 27):** the default outbox leadership is
  transaction-scoped (`pg_try_advisory_xact_lock` per batch); the session design below stays as `leadership: 'session'`.
- **Deciders:** platform, checkout, payments
- **Related:** ADR-017 (outbox publisher), ADR-021 (resilience), Part 21.5 (locks and fencing),
  `docs/architecture/consistency.md`, `labs/part-26/`

## Context

Part 26 tested three assumptions that earlier Parts made, with real PostgreSQL, real iptables and the real
services' code:

1. **"One outbox publisher per service"** (ADR-017). The leader holds a session advisory lock on one
   connection and publishes on other pool connections.
   - Lab S1: when PostgreSQL ended the lock session and the client was not told (as a NAT or proxy idle
     timeout does), the standby became leader in ~35 ms **and the old leader kept publishing** (3–9
     messages in 4 s across runs, and it still believed it was the leader). **Split brain.**
   - Lab S2: a leader cut off from PostgreSQL kept the lock for **> 20 s** (server keepalive default 2 h;
     unacknowledged NOTIFYs follow TCP retransmission, ~15 min). The outbox stalled: 1 700 messages
     waiting.
2. **"Clocks agree."** Four jobs compare a timestamp written by one pod with another pod's "now". The
   reservation sweeper's margin is 4 min. Lab: a sweeper pod 5 min fast released the stock of 1 of 5
   customers who were still paying; 10 min fast, 3 of 5.
3. **"A circuit breaker protects PayFast"** (ADR-021). It does, but the payment consumer kept taking
   messages; each failed at once and burned a delayed retry. Control run: with 20 ms retries, 10 of 10
   payments were in the DLQ within ~0.4 s.

## Decision

1. **Fenced outbox leadership** (`@shopflow/messaging`):
   - every publishing transaction runs **on the lock session**; a statement that fails there (including a
     5 s client-side query timeout) drops leadership;
   - the lock session sets `tcp_keepalives_idle = 5`, `interval = 1`, `count = 3` and
     `tcp_user_timeout = 8 000` ms, so the server frees the lock of a vanished leader within seconds.
   - `fenced: false` / `lockSessionKeepalive: null` reproduce Part 17 for the lab only.
2. **Clock-skew guard** (`@shopflow/postgres`, `createClockGuard`): every process measures its clock
   against PostgreSQL's (`clock_timestamp()`, one round trip, offset ± RTT/2) every 30 s. The four
   time-based jobs (reservation sweeper, saga timeouts, key promotion, reconciliation) run only while
   `|offset| + uncertainty ≤ MAX_CLOCK_SKEW_MS` (default 1 000 ms). Otherwise: skip, log an error.
3. **Consumers follow the circuit** (payment-service): open → `pause()` (basic.cancel, messages wait in
   the queue); half-open → `resume({ prefetch: 1 })`, one trial; closed → normal prefetch.
4. **Lock order** stays as it is (inventory `loadForUpdate` sorts SKUs) and is now a written rule: any
   transaction that locks several rows of one kind locks them in key order. Lab: customer line order
   → 358 deadlocks, 27 of 40 orders failed even after 10 tries; sorted → 0.
5. **Written consistency model** per store and per user-visible read (`consistency.md`): money and stock
   only in C stores; everything A/L is derived or protective and re-checked at checkout.

## Options considered for leadership

| | Session lock, publish elsewhere (Part 17) | **Session lock, publish on it (chosen)** | Lease table + fencing token | Kubernetes Lease |
|---|---|---|---|---|
| Safety under a silent session loss | ❌ two publishers (lab S1) | ✅ the deposed leader cannot write | ✅ if every write checks the token | ❌ without a token: the same problem |
| Takeover after a partition | > 20 s (2 h default) | ~8.5 s (lab S2) | lease TTL | lease TTL |
| New moving parts | — | none | a table, token checks in every UPDATE | API-server dependency, RBAC |

## Consequences

- ✅ No split brain in the outbox under the partitions tested; takeover after a partition ~8.5 s.
- ✅ A pod with a wrong clock stops making time-based decisions instead of making wrong ones.
- ✅ A PayFast outage no longer drains payment commands into the DLQ.
- ❌ **A takeover can still duplicate:** a leader that sent a batch but could not mark it published is
  followed by a new leader that sends it again (lab S2: 1 duplicate). At-least-once, as before; the inbox
  absorbs it (Part 10).
- ❌ A skipped sweep or timeout is late, not wrong — but if *every* pod's clock is off (e.g. the database
  host's clock is wrong), all of them stop. Alert on `clock-guard skipped` (Part 29).
- ❌ The guard trusts PostgreSQL's clock. That is the right reference for decisions about rows in
  PostgreSQL; it does not fix JWT or webhook tolerances against other clocks (NTP still required).
- ❌ While paused, payment commands wait without a per-message deadline; the saga's 15-minute payment
  timeout (Part 16) bounds the wait.
- ❌ The partition lab needs root and iptables; it runs in CI only on a runner that allows that.

## When to revisit

- Outbox publishing must scale beyond one publisher per service: partition the outbox (by key hash) with
  one fenced leader per partition, or move to CDC (Debezium, Part 17.6).
- A managed PostgreSQL proxy (RDS Proxy, PgBouncer in transaction mode) is introduced: session advisory
  locks do not survive transaction pooling — the publisher needs a direct connection or a lease table.
- Clock-guard skips appear in production: investigate NTP before raising `MAX_CLOCK_SKEW_MS`.
