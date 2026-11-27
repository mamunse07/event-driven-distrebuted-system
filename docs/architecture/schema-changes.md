# ShopFlow — schema changes without downtime (Part 28)

Status: baseline since Part 28 (ADR-024). Applies to every PostgreSQL database of every service.
Evidence: `labs/part-28/`, `packages/postgres/test/migrate.test.js`, `services/order-service/test/integration/payment-token.test.js`.

---

## 1. The tool and how it runs

- **node-pg-migrate** (9.x) behind `@shopflow/postgres` `createMigrator`. Files in
  `services/<svc>/src/adapters/persistence/migrations/`, numbered, run in order; history in `pgmigrations`.
- **Order is checked:** a migration that arrives after a newer one already ran (two branches merged) is
  refused, not applied out of order.
- **One runner at a time, without deadlocks:** the wrapper takes the advisory lock by polling
  `pg_try_advisory_lock` and runs node-pg-migrate with `noLock` on the same connection. Lab
  (`migrator-lab.js`, 3 pods × 4 rounds, a `CREATE INDEX CONCURRENTLY` migration): node-pg-migrate's own
  `fail` mode → 8 of 12 runners fail; `wait` mode → deadlocks, and in 1 of 4 rounds an **INVALID index
  recorded as applied**; ours → 12 of 12, index valid 4 of 4.
- **`lock_timeout` 3 s per DDL, retried 5 times** with growing pauses (§3).
- **Where it runs:** a Kubernetes Job (or init step of the deploy pipeline, Part 35) **before** the new pods
  roll out, with a **direct** database URL (not PgBouncer, Part 27.2). Pods never migrate on start.
- **Startup gate:** each release lists the migrations it needs (`REQUIRED_MIGRATIONS`); its API reports
  not-ready and its worker does not start consumers until they ran (`assertMigrated`). A rollout whose
  migration failed stalls with the old pods serving — instead of new pods failing every request.
- **Transition (remove in 0.30):** the old history table `schema_migrations` was adopted on first run, and
  new migrations are recorded there too, so an image of 0.27 or older does not re-run them after a rollback.

## 2. What a migration may do (`tools/migration-lint.js`, `npm run check:migrations`)

| Change | Lock / cost on a live table | Rule |
|---|---|---|
| `ADD COLUMN` nullable, or with a constant `DEFAULT` | catalog only (PG 11+), ms | ✅ |
| `ADD COLUMN … NOT NULL` without default | fails on a non-empty table | ❌ add nullable, backfill, then constraint |
| `CREATE INDEX` | blocks writes for the whole build | `CONCURRENTLY`, in a `.js` migration with `pgm.noTransaction()` and `createIndexConcurrently()` (drops an INVALID leftover first) |
| `DROP INDEX` | ACCESS EXCLUSIVE | `CONCURRENTLY` |
| `ALTER COLUMN … TYPE` | table rewrite under ACCESS EXCLUSIVE (most types) | new column + backfill + switch (§4) |
| `RENAME` column/table | instant — and breaks the running version | expand/contract (§4) |
| `ADD CONSTRAINT CHECK / FOREIGN KEY` | full scan under a write-blocking lock | `NOT VALID`, then `VALIDATE CONSTRAINT` in a later migration (scan without blocking writes) |
| `SET NOT NULL` | full scan under ACCESS EXCLUSIVE | first a validated `CHECK (x IS NOT NULL)`; PG 12+ then skips the scan |
| `DROP COLUMN / TABLE` | instant | only in a **contract** step, with a `-- contract:` line naming what was expanded and when |
| `UPDATE / DELETE / INSERT … SELECT` | one huge transaction, WAL burst, replica lag | a batched, idempotent job (§5), never in the schema migration |

A finding is accepted only with a reason in the file: `-- migration-lint: allow <RULE> <why>`.
Migrations from before Part 28 are grandfathered (they ran everywhere already).

## 3. Locks: the queue is the danger, not the DDL

Every DDL takes a table lock. While it **waits** for one (a long transaction holds the table), every new
query on the table queues **behind the DDL**. Lab (`ddl-lock-lab.js`): `ADD COLUMN` (a millisecond change)
behind a 4 s report transaction stopped all 16 readers for **3.5 s**; with `lock_timeout = 200 ms` + retry,
the longest read was **204 ms** and the migration still finished.
- `lock_timeout` on every migration connection (wrapper default 3 s; lower for hot tables).
- `statement_timeout` / `idle_in_transaction_session_timeout` on application roles keep long transactions rare.
- Before a migration on a hot table: `SELECT … FROM pg_stat_activity WHERE xact_start < now() - interval '1 min'`.

## 4. Expand and contract

Any change that the running release would not understand is split over **releases**, so that at every
moment every version that can run (during the rollout, and after a rollback) works:

| Phase | Schema | Code | Rollback to previous release |
|---|---|---|---|
| **expand** (migration) | add the new thing; old thing stays | — | ✅ |
| release N | — | writes **both**, reads new ?? old | ✅ (old reads old) |
| backfill (job) | — | fills new for old rows | ✅ |
| release N+1 | — | writes new only, reads new ?? old | ✅ to N; ❌ to N−1 |
| **contract** (migration, ≥ one release later) | drop the old thing | — | ❌ (forward fix only) |

**ShopFlow's first one — the payment token (ADR-016 promised at-rest encryption):**

| | 0.27 | **0.28 (this Part)** | 0.29 | 0.30 |
|---|---|---|---|---|
| schema | `payment_token` | + `payment_token_enc` BYTEA + wipe trigger (007) | same | − `payment_token`, − trigger |
| writes | plaintext | plaintext **and** blob (`PAYMENT_TOKEN_STORAGE=dual`) | blob only, plaintext NULL (`encrypted`) | blob |
| reads | plaintext | blob ?? plaintext | blob ?? plaintext | blob |
| job | — | `tools/payment-token-backfill.js` | `… --clear-plaintext` | — |

Mixed versions are not hypothetical (`mixed-version-lab.js`, 300 checkouts, every step on a random version):
skipping the expand phase → **69 failed saga steps** ("no payment token"); dual write without the trigger
→ **119 finished sagas still holding a token** (0.27 wiped only the plaintext); dual write + trigger → 0 and 0.
The trigger covers 0.27 + 0.28. 0.27 and 0.29 must never run together — which is exactly the rollback rule.

## 5. Backfills

- A script/Job, not a migration: batches of ≤ 500–5 000 rows, each its own transaction, `FOR UPDATE SKIP
  LOCKED` (never waits on live traffic), idempotent (re-run until it reports 0), resumable.
- Throttle to the replicas' lag (Part 27.3) on big tables.
- Write the same invariant check the code relies on, and run it after the backfill.

## 6. Rollback

- **Code rollback is the normal undo**; it must work one release back, always (that is what §4 buys).
- **Down migrations are not written** (`export const down = false`). A down that drops a column destroys the
  data written since; a down that re-adds it cannot bring the data back. Recovery from a bad migration =
  a new forward migration, or PITR next to production (Part 27.7) for data.
- **A contract step is the point of no return.** It ships only after one full release with the new path and
  after the backfill reported 0.
- **Dropping is not erasing** (`forget-lab.js`): after `SET payment_token = NULL` 1 968 of 2 000 tokens were
  still readable in the table file after VACUUM; after `DROP COLUMN`, 2 000 of 2 000. Only `VACUUM FULL`
  (a rewrite under ACCESS EXCLUSIVE — use `pg_repack` live) removed them from the table, and the WAL, the
  WAL archive and backups keep them for their retention (14 days, Part 27.7). Plan erasure of sensitive
  data with those retention windows in mind; do not promise "deleted now".

## 7. Big structural changes

Converting the live outbox into a table partitioned by day (`outbox-partition-lab.js`, 1 M rows, 8 writers,
2 publishers): unique index `CONCURRENTLY` (0.9 s, slowest INSERT 54 ms) → `UNIQUE USING INDEX` → `CHECK …
NOT VALID` + `VALIDATE` → one swap transaction (rename, partitioned parent, ATTACH the old table as the
first partition, 3 new days, trigger): **28–30 ms**, 0 INSERT errors, every row published once, 0 out of
order per key. Runbook when the Part 27.4 trigger fires; not applied yet.

## 8. Review checklist for a migration PR

1. Lint green, or each exception reasoned.
2. Which release needs it (`REQUIRED_MIGRATIONS`) and which release can drop the old path?
3. Can the **previous** release run against the new schema? (If not: split it.)
4. Locks taken, on which tables, for how long — and are those tables hot?
5. Any data change → a separate, batched job.
6. Tested on a production-sized copy (Part 27.1) when it scans or rewrites.
