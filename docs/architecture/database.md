# ShopFlow — database scaling policy (Part 27)

Schema changes (migrations, expand/contract, rollback): `schema-changes.md` (Part 28).

Status: baseline since Part 27 (ADR-023). Numbers below come from `labs/part-27/` on one machine
(PostgreSQL 16, local replica, local PgBouncer 1.22); they show **shape and order of magnitude**, not
the capacity of a production cluster.

Each service owns one PostgreSQL database (Part 3). Nothing here shares a database between services.

---

## 1. Connection budget

PostgreSQL gives every connection its own backend process (~5–10 MB, and contention inside the server
grows with active backends). `max_connections` is a budget shared by **every pod of every process type**
of a service:

```
needed = Σ over process types (max pods × DATABASE_POOL_MAX) + migration job + ops/superuser reserve
```

| order-service | pods (HPA min–max) | pool | worst case |
|---|---|---|---|
| API (`server.js`) | 3–12 | 10 | 120 |
| worker (saga, outbox, sweepers) | 2 | 10 | 20 |
| migration job | 1 | 1 | 1 |
| reserve (`superuser_reserved_connections`, ops) | — | — | 5 |
| **direct total** | | | **146 > 100** |

Lab (`pool-lab.js` A, `max_connections` 100): 3 pods → 2 786 commits/s; 12 pods direct → **986/s,
1 633 "too many clients" errors**, p99 735 ms. More pods made checkout slower and broke it.

**Policy**
- **API processes connect through PgBouncer, transaction pooling** (`DATABASE_BEHIND_POOLER=true`).
  Server connections per service = PgBouncer `default_pool_size` (start at 20), independent of the pod
  count. Lab: 12 pods → 21 server connections, 1 799 commits/s, 0 errors.
- **Workers and the migration job connect directly.** They need session features: `LISTEN` (outbox
  wake-up), session advisory locks (migrator). Their pod count is fixed, so their budget is fixed.
- With `behindPooler`, `createPool` does **not** send `statement_timeout` as a startup parameter
  (PgBouncer refuses the connection: *unsupported startup parameter*). The default comes from the role:
  `ALTER ROLE order_svc SET statement_timeout = '5s'`. Per-request deadlines use `SET LOCAL`, which is
  safe in transaction pooling.
- **Never `SET` (session) through PgBouncer.** It stays on a server connection that the next client gets.
  Only `SET LOCAL`, inside a transaction.
- HPA `maxReplicas` × pool is reviewed whenever either changes; the review fails if the **direct**
  total exceeds 80 % of `max_connections`.

What breaks behind a transaction pooler (and what ShopFlow does about it):

| Session feature | Behind PgBouncer (transaction mode) | ShopFlow |
|---|---|---|
| session advisory lock | lands on a shared server connection; re-entrant for the next client, outlives its owner | outbox: transaction-scoped lock (§7); migrator: direct connection |
| `LISTEN` | registered on a server connection the client no longer owns | workers direct; polling is the guarantee anyway |
| `SET` | leaks to other clients | `SET LOCAL` only |
| prepared statements (named) | PgBouncer ≥ 1.21 can track protocol-level ones (`max_prepared_statements`); `pg` uses unnamed ones by default | nothing named |
| temp tables, `WITH HOLD` cursors | lost or leaked | not used |

## 2. Index policy

- Every query a service runs on a hot path is in its repository module; a new query comes with the index
  it needs **in the same PR**, or a note why a scan is fine (small table).
- **Find the slow ones with data, not guesses:** `pg_stat_statements` (enabled in every cluster),
  sorted by `total_exec_time`, after a representative load. Then `EXPLAIN (ANALYZE, BUFFERS)` on a
  production-sized copy.
- **Partial indexes for queues:** a table used as a queue (outbox, sagas waiting, keys to expire) gets a
  partial index on exactly the "still to do" predicate; the query must repeat that predicate **literally**
  (PostgreSQL proves `WHERE` implication only for simple forms).
- **Build indexes on live tables `CONCURRENTLY`**, in a `.js` migration with `pgm.noTransaction()` and
  `createIndexConcurrently(pgm, name, definition)` (Part 28; Part 27 used a `.sql` marker comment). The
  helper drops an **INVALID** index left by a failed earlier build before building again.
- Unused indexes cost every write: review `pg_stat_user_indexes.idx_scan = 0` once a quarter.

Part 27.1 finding: `outboxBacklog()` (every worker's readiness probe, every 10 s, 3 workers) counted
parked rows in the same pass as pending ones: a full scan of the outbox. With 2 M rows: **98.5 % of the
database time, 194 ms and ~330 MB of buffers per call**. Fixed with three sub-queries and
`outbox_parked_idx`: 0.89 ms.

## 3. Read replicas

| Read | Where | Why |
|---|---|---|
| Anything inside a decision (checkout, reservation, payment, saga) | **primary**, in the transaction | stale data here means wrong money or stock |
| "My order" right after placing it | **primary**, or replica with the write's LSN (`createCausalReader`) | read-your-writes |
| Order history, admin lists, reports | replica, no token | seconds of staleness are fine and labelled |
| Search, catalog pages | not PostgreSQL (OpenSearch, MongoDB, Redis) | Part 19, 20 |

- Lab (`replica-lab.js`, 8 writers): replay lag p50 1.2 ms, p99 4.7 ms on one machine — and still
  **711 of 1 000** read-after-write lookups missed the row on the replica. Lag is small, the window is
  real.
- **LSN token** (`currentLsn` after the write → `reader.query(…, { minLsn })`): 0 stale; the replica
  answered all 1 000 after a short wait (read p50 6.6 ms vs 0.6 ms). If the replica is not there within
  `maxWaitMs` (50 ms), the **primary** answers.
- `synchronous_commit = remote_apply` also gave 0 stale reads but slows **every** commit and stalls writes
  when the replica is down; not used for API writes.
- Alert: replay lag > 5 s for 2 min. A replica that lags is taken out of read routing (the causal reader
  already falls back per request).
- **Honest status:** `createCausalReader` is in `@shopflow/postgres` and unit-tested; **no service
  routes reads to a replica yet.** No ShopFlow read path is replica-bound today: the order-history page is
  the first candidate when the primary's read load justifies it.

## 4. Partitioning and sharding

- **No sharding.** Every ShopFlow database fits one primary with large headroom; sharding adds
  cross-shard queries, resharding and a routing layer. Revisit when one service's write rate or data
  size outgrows the largest instance class after vertical scaling, partitioning and archiving.
- **Partitioning (declarative, by time) — trigger-based, not yet applied:**
  - `outbox` (order, inventory, payment) **by day**, when published rows retained exceed ~50 M or the
    purge job's DELETE + VACUUM stops keeping up. Lab: removing one day of 400 000 rows —
    DELETE 1 900 ms, **113 MB WAL**, table size unchanged, 400 000 dead rows; `DROP` partition
    139 ms, **0 MB** WAL, space returned.
  - Price: the primary key must include `created_at`; queries without the partition key visit every
    partition (pending-rows query: 8 index scans, 0.106 ms vs 0.027 ms — fine for 8, not for 800);
    partitions must be created ahead (a job, or `pg_partman`).
  - Candidates next: `processed_messages` (inbox), `order_timeline`.

## 5. Hot rows

- A row lock is held **for the whole transaction**. Throughput on one hot row ≈ 1 / (lock hold time).
  Lab: one SKU through the real `reserveInventory` handler: 165/s, p99 1 030 ms; spread over 50 SKUs:
  520/s, p99 118 ms. Raw SQL: autocommit UPDATE 899/s; the same UPDATE + 3 ms more inside the
  transaction 188/s; split over 8 bucket rows 1 596/s.
- **Policy:** keep the hot UPDATE late in the transaction and the transaction short (no network calls
  inside — already a rule since Part 5).
- **Buckets** (stock of one SKU split over N rows) are **not implemented**: they complicate "is there any
  stock left" and returns. Revisit trigger: a planned flash sale with expected peak > 100 reservations/s
  on one SKU, or `inventory` lock-wait p99 > 200 ms for one SKU.

## 6. High availability and failover

| | RPO (data lost on a primary loss) | Write latency | Primary blocks when |
|---|---|---|---|
| async replica (default) | everything not yet streamed — lab: **6 651 acknowledged commits** after a 2 s replication cut | none added | never |
| **sync** (`synchronous_standby_names`, `ANY 1 (…)` over ≥ 2 standbys) | **0 acknowledged commits** (lab) | + one network round trip | no synchronous standby answers |

**Decision:** order-, inventory- and payment-service databases run **synchronous commit to one of two
standbys in other AZs** (`ANY 1`), so one standby can fail without blocking writes. auth, reporting:
async. Lab promotion took ~170 ms; in a managed service the whole failover (detection + DNS) is
typically tens of seconds — the client side must retry (Part 25).

**Fencing the old primary:**
- After failover the old primary must never accept writes again. In the lab it came back with rows the
  new primary did not have (async: 6 651; sync: 4 commits never acknowledged to the client).
- Rule: an old primary rejoins **only** as a replica of the new one, after `pg_rewind` (or a fresh base
  backup). Managed services (RDS, Cloud SQL, Patroni) do this with STONITH/fencing; never start an old
  primary by hand "to have a look" with clients pointed at it.
- Clients find the primary via one DNS name / service; pods reconnect on error (pg pool does).

## 7. Outbox leadership with a pooler

Default since Part 27: every publisher batch runs in its own transaction that begins with
`pg_try_advisory_xact_lock(hashtext('outbox:<service>'))`. Lock and work commit or roll back together;
nothing lives on a session, so it works directly and through PgBouncer.
- Lab (`pool-lab.js` B, 10 trials through PgBouncer): session leadership — two batches at once in 4/10,
  lock left behind in 5/10; transaction-scoped — 0 and 0.
- Partition (`leader-partition-lab.js`): takeover 28–59 ms, the cut-off leader publishes 0 after
  takeover. Worst case: a leader cut off **inside** a batch keeps its transaction (and lock) until the
  server notices: `tcp_user_timeout` 8 s, `idle_in_transaction_session_timeout` 30 s as the last resort.

## 8. Backup and restore

- **PITR:** continuous WAL archiving to object storage (versioned, other account/region, retention 14
  days) + a base backup every day. Lab (`pitr-lab.js`): after `DELETE FROM orders`, base backup + WAL
  replay to the moment before → **15 000 of 15 000 orders back, 0 of the 100 written after the
  accident**, ~0.8 s for 55 MB.
- **PITR restores the whole cluster to a new instance.** Recovering from an accident in one table means:
  restore next to production, copy the lost rows back, reconcile what happened after (here: 100 orders
  placed after the DELETE exist only in production).
- `pg_dump` per service: daily, for a 2nd copy and for schema-level restores; it is a snapshot of one
  moment, not a point in time.
- **Restore drill, monthly, automated:** restore the latest backup to a scratch instance, run
  `migrate --check` and row-count/checksum queries, record the time. **A backup that was never restored
  is not a backup.** RTO target: < 1 h for order-, inventory-, payment-service.
- Backups contain personal data (Part 24): encrypted, same retention/erasure rules as production.

## 9. Gaps (honest)

- No load test of product-service (MongoDB could not be installed in the lab environment; Part 25).
- `createCausalReader` is not wired into any service (§3).
- All labs ran on one machine: no real network latency between AZs; sync-commit cost is understated.
- Partitioning (§4) and buckets (§5) are designed with triggers, not built.
