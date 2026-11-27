# ADR-004: Saga, not two-phase commit, for the checkout

- **Status:** Accepted — Part 15 (the saga shape was assumed since Part 2.8; this records why 2PC was rejected)
- **Deciders:** checkout, fulfilment, payments, platform
- **Related:** Part 6 (database per service), `docs/architecture/checkout-saga.md`, Part 16 (implementation)

## Context

A checkout changes three databases (order, inventory, payment) and moves money at an external PSP
(PayFast). With each step as an uncoordinated local transaction, a crash between steps leaves:

- orders stuck in `PENDING`;
- stock held for orders that never complete;
- **customers charged for orders that do not exist**.

`labs/part-15/dual-write-lab.js` reproduced each case 100 out of 100 times at its crash point.
One ACID transaction is impossible: the databases are separate (PostgreSQL: *"cross-database
references are not implemented"*), and the PSP is not a database at all.

## Options

| | A. Distributed transaction (2PC / XA) | **B. Saga (local transactions + compensations)** | C. Merge into one service and one database |
|---|---|---|---|
| Atomicity | ✅ all-or-nothing | ⚠️ eventually: compensations or forward retries | ✅ |
| Isolation | ✅ locks held until commit | ❌ intermediate states visible (lab scenario 6); countermeasures needed | ✅ |
| Includes the PSP | ❌ PayFast, like every card PSP, has no PREPARE | ✅ via idempotency key + pivot step | ❌ |
| Coordinator crash | ❌ in-doubt transactions hold row locks until the coordinator's log is read (lab C1/C2) | ✅ the saga resumes from persisted state (lab scenario 5) | n/a |
| Latency / throughput (lab, same host, no network) | ❌ 2–2.5× latency per checkout; hot-SKU throughput 35–50% of local commits | ✅ each step is a short local transaction | ✅ |
| Availability | ❌ every participant must be up, simultaneously | ✅ steps run when their service is up; messages wait | ✅ but it is one service again |
| Support in our stack | ⚠️ PostgreSQL `PREPARE TRANSACTION` (off by default); no coordinator in Node; brokers are not XA participants | ✅ RabbitMQ commands, Kafka events, outbox, inbox, already built | — |
| Team autonomy (Part 1, Part 6) | ❌ shared coordinator, lockstep | ✅ | ❌ |

## Decision

**B: an orchestrated saga** (orchestrator in order-service, Part 2.8). It is defined in
`docs/architecture/checkout-saga.md`:

- Steps 1–2 are compensatable.
- Payment is the pivot.
- Steps after the pivot are retriable and idempotent.

The lack of isolation is countered by:

- semantic locks (`PENDING` / `AWAITING_PAYMENT`);
- reservation TTLs;
- stock updates that cannot lose writes (row lock or conditional update).

## Consequences

- ✅ No component can hold a lock on another service's rows. A crash anywhere is recovered by
  re-running the saga from its stored state.
- ✅ The PSP fits into the same model as everything else (idempotency key, Part 10.7).
- ❌ Customers can observe intermediate states. Example: "out of stock" for a unit that is released
  seconds later. This is a product decision as much as a technical one. Mitigations: short
  reservation TTL, "processing" status in the UI.
- ❌ More code than a single transaction: every step needs a compensation or a retry policy, and
  the saga needs timeouts and stuck-saga detection (Part 16).
- ❌ Testing must cover every failure point. `saga-walkthrough-lab.js` is the start; Part 16 adds the real tests.

## When to revisit

- **A step is added that cannot be compensated *and* cannot be made idempotent** → redesign the
  step (reserve-then-confirm at the provider), not the saga.
- **Two services always change together in one saga step and share a lifecycle** → consider merging
  them (option C), not 2PC.
- **2PC inside one database cluster for an internal reason** (e.g. a migration tool): allowed as a
  one-off, never as a cross-service runtime protocol.
