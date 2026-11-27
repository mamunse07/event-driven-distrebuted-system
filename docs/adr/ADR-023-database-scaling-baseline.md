# ADR-023: Database scaling baseline — pooler, transaction-scoped outbox leadership, sync standby, PITR

- **Status:** Accepted — Part 27. Amends ADR-022 decision 1 (outbox leadership default). Amended by ADR-030 (HA of auth/reporting, Part 34); amended by ADR-036 (Part 40: decision 2, PgBouncer for APIs, is NOT yet deployed — required before `check:connections` headroom falls below one HPA's worth of pods)
- **Deciders:** platform, checkout, payments
- **Related:** ADR-017 (outbox), ADR-021 (resilience, deadlines), ADR-022 (leadership),
  `docs/architecture/database.md`, `labs/part-27/`

## Context

Part 27 measured ShopFlow's PostgreSQL usage with seeded production-sized data and real failures
(one machine, PostgreSQL 16, local replica, PgBouncer 1.22):

1. **Slowest query:** `outboxBacklog()` — the readiness probe of every worker — full-scanned the outbox:
   98.5 % of database time with 2 M rows (194 ms per call). A bug since Part 17.
2. **Connections:** 12 API pods × pool 10 > `max_connections` 100 → 1 633 errors, throughput −65 %.
3. **PgBouncer** fixes (2), but breaks two Part 17/26 designs: the session-lock outbox leader (two
   leaders at once in 4/10 trials, leaked locks in 5/10) and `createPool` itself (`statement_timeout`
   startup parameter refused: no connection at all).
4. **Migrator:** blocking `pg_advisory_lock` + `CREATE INDEX CONCURRENTLY` deadlocked when several
   pods migrated at once.
5. **Replicas:** 711/1 000 read-after-write lookups stale at ~1 ms lag.
6. **Failover:** async replica, primary crash after a 2 s replication cut → 6 651 acknowledged orders
   lost; synchronous → 0.
7. **Accidental DELETE:** recoverable only with WAL archiving (PITR).
8. **Part 25 gap:** a request deadline did not bound its SQL statements.

## Decision

1. **PgBouncer (transaction pooling) in front of every service database for API processes**;
   workers and migrations connect directly. `DATABASE_BEHIND_POOLER=true` → `createPool` sends no
   `statement_timeout`; the role carries it (`ALTER ROLE … SET statement_timeout = '5s'`). No session
   `SET` through the pooler.
2. **Outbox leadership is transaction-scoped by default** (`leadership: 'transaction'`):
   `pg_try_advisory_xact_lock` at the start of each batch transaction, `SET LOCAL
   idle_in_transaction_session_timeout = 30 s` and TCP timeouts. `'session'` stays for direct
   connections and labs. LISTEN on a separate connection, as a hint only.
3. **Deadline → `SET LOCAL statement_timeout`** in `unitOfWork(work, { deadline })`; a statement
   cancelled by it is `DatabaseDeadlineError` (504). Used by `place-order`.
4. **Index rules** (database.md §2): queues get partial indexes and literal predicates; live tables get
   `CREATE INDEX CONCURRENTLY` in no-transaction migrations (Part 28: `.js` + `pgm.noTransaction()`); the migrator takes its lock
   by polling `pg_try_advisory_lock`. `pg_stat_statements` on every cluster.
5. **Read replicas** only for reads that tolerate staleness, or with an LSN token
   (`createCausalReader`, fall back to the primary after 50 ms). Decisions read the primary.
6. **HA:** order-, inventory-, payment-service: synchronous commit, `ANY 1` of two standbys in other AZs.
   auth, reporting: async. An old primary rejoins only via `pg_rewind`/rebuild.
   **Update (Part 34, ADR-030):** on RDS, "ANY 1 of two standbys" is a Multi-AZ DB cluster (semi-synchronous);
   auth and reporting run on a Multi-AZ instance — synchronous, stronger than "async", chosen because it is the
   simpler managed option.
7. **Backups:** WAL archiving + daily base backup (PITR, 14 days), daily `pg_dump`, a monthly automated
   restore drill.
8. **Not now:** sharding; partitioning (outbox by day — trigger: > ~50 M retained rows or purge lag);
   inventory buckets (trigger: > 100 reservations/s on one SKU planned).

## Options considered (outbox leadership behind a pooler)

| | Session lock (ADR-022) | **Transaction-scoped lock (chosen)** | Lease table + token | Publisher always direct |
|---|---|---|---|---|
| Works behind PgBouncer | ❌ lab: 4/10 overlapping batches | ✅ 0/10 | ✅ | ✅ (no pooler) |
| Fencing | needs keepalive tuning (Part 26) | by construction: lock dies with the work | token check in every UPDATE | as Part 26 |
| Takeover (lab) | 8.5 s after a partition | 28–59 ms (worst case: up to 8–30 s mid-batch) | lease TTL | 8.5 s |
| Cost | — | a lock attempt per poll per replica (~1/s) | table, renewals | a deployment rule someone can break |

## Consequences

- ✅ Pod count no longer drives server connections for API processes.
- ✅ The outbox needs no special connection; split brain impossible by construction.
- ✅ Measured RPO 0 for orders, stock and payments on a single-node failure.
- ❌ Every write in those three services waits for a standby acknowledgement (one cross-AZ round trip,
  typically 1–2 ms; not measured across real AZs).
- ❌ PgBouncer is one more component to run, monitor (`SHOW POOLS`: `cl_waiting`) and make HA.
- ❌ Session-only features are banned on API connections; reviewers must know the list (database.md §1).
- ⚠️ `createCausalReader` exists but no service uses a replica yet.

## Revisit when

- A service's primary CPU > 60 % sustained after query fixes → replicas for history/admin reads, then
  vertical scaling, then partitioning; sharding last.
- Cross-AZ sync commit adds > 5 ms p99 → reconsider per service.
- Managed RDS Proxy / built-in pooling replaces PgBouncer → re-run `pool-lab.js` B against it.
