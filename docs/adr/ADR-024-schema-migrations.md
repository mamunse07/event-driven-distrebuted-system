# ADR-024: Schema migrations — node-pg-migrate behind a safe runner, expand-and-contract, forward-only

- **Status:** Accepted — Part 28
- **Deciders:** platform, checkout, payments
- **Related:** ADR-016 (payment token), ADR-023 (database baseline), `docs/architecture/schema-changes.md`,
  `labs/part-28/`

## Context

1. Parts 10–27 used a 40-line runner of our own: no order check (a migration merged late would run out of
   order), no dry run, `.sql` only, and a no-transaction marker comment added in Part 27.
2. The roadmap named **node-pg-migrate**. Used as documented with several runners at once, its lock modes either fail
   the other runners (`fail`: 8 of 12 failed — fine for one Job, a crash loop if pods migrate on start) or deadlock with `CREATE INDEX CONCURRENTLY` (`wait`) — and once left an
   INVALID index recorded as applied (`migrator-lab.js`).
3. A millisecond `ADD COLUMN` queued behind a 4 s report stopped all reads of the table for 3.5 s (`ddl-lock-lab.js`).
4. ADR-016 promised at-rest encryption of the saga's payment token for Part 24; it was not done. Changing a
   column's representation while two releases run is the textbook expand-and-contract case.

## Decision

1. **node-pg-migrate inside `createMigrator`**: our polling advisory lock + `noLock`, `checkOrder`,
   `lock_timeout` (3 s) with 5 retries, adoption of the Part 10 history, dual recording until 0.30. `.js`
   migrations for `noTransaction()`; `createIndexConcurrently()` drops an INVALID leftover before building.
2. **Migrations run as a Job before the rollout**, never on pod start; releases declare
   `REQUIRED_MIGRATIONS` and stay not-ready until they ran.
3. **Migration lint in CI** (`npm run check:migrations`): locking DDL, renames, drops outside a contract step,
   validating constraints, data changes.
4. **Expand and contract** for every change the running release would not understand; data moves in
   batched, idempotent jobs; contract no earlier than one release after the switch.
5. **Forward-only:** no down migrations. Undo = code rollback one release (always possible by rule 4), a new
   forward migration, or PITR for data (ADR-023).
6. **Payment token** encrypted at rest (AES-256-GCM, order id as associated data, `PAYMENT_TOKEN_KEY`), rolled
   out over 0.28 (dual), 0.29 (encrypted), 0.30 (contract), with a wipe trigger for 0.27 + 0.28 overlap.

## Options considered (runner)

| | Own runner (Part 10) | node-pg-migrate as documented | **node-pg-migrate in our wrapper (chosen)** | Atlas / Flyway / Sqitch |
|---|---|---|---|---|
| Order check, JS migrations, CLI with dry run | ❌ | ✅ | ✅ | ✅ |
| 3 runners + CONCURRENTLY (lab) | ✅ (after Part 27 fix) | ❌ 8/12 fail, or deadlock | ✅ 12/12 | not tested |
| Node-only toolchain | ✅ | ✅ | ✅ | ❌ (JVM / Go binary) |
| Declarative diff of schema | ❌ | ❌ | ❌ | ✅ (Atlas) |

## Consequences

- ✅ Rollouts and rollbacks of one release are safe by construction; the lint catches the common locking mistakes.
- ✅ The PSP token is no longer stored in plaintext by 0.29 — and the plan says honestly when it is gone from disk (WAL/backups: 14 days).
- ❌ Every representation change costs three releases and a job.
- ❌ We depend on node-pg-migrate's internals (`runner` with an external client and `noLock`); upgrades re-run `migrator-lab.js`.
- ⚠️ The token still travels in plaintext inside the `ProcessPayment` command (outbox row, RabbitMQ) — out of scope here; see "Revisit".

## Revisit when

- The outbox partitioning trigger of ADR-023 fires → run the `outbox-partition-lab.js` procedure as a migration series.
- A PSP authorization hold replaces token storage (ADR-016 alternative) → the token column disappears entirely.
- Outbox retention of RESTRICTED payloads (`ProcessPayment`) → encrypt the payload field or shorten retention for commands.
