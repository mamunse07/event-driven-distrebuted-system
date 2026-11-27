# ADR-035: Failure handling baseline — drills with invariants, enforced call budgets, poison by contract, order-insensitive projections

- **Status:** Accepted — Part 38. Amends ADR-008, ADR-014, ADR-016 and ADR-021 (see their status lines)
- **Deciders:** platform, service owners
- **Related:** ADR-012 (delayed retries), ADR-014 (Kafka consumer retries), ADR-015 (contracts), ADR-016 (saga timeouts),
  ADR-018 (idempotency), ADR-021 (resilience policy), ADR-023 (database baseline), ADR-026 (alerts), ADR-034 (DR),
  `labs/part-38/`, `docs/architecture/connection-budget.yaml`

## Context

Every earlier Part tested its own mechanism in isolation. Part 38 injected eighteen production failures into the
REAL checkout path (gateway, order API and worker, inventory and payment workers, PostgreSQL, RabbitMQ, Kafka,
Prometheus) under traffic, and checked six invariants after each (every order terminal; CONFIRMED ⇒ charged and
sold once; CANCELLED ⇒ not charged; no reservation left; stock = initial − sales; no outbox row left). Most held.
The ones that did not were not exotic — each was an assumption written in a comment or a constant:

1. a re-sent ReserveInventory after a RabbitMQ outage arrived after the commit: 37 of 280 orders kept a phantom
   reservation (I4);
2. the PSP call timeout (10 s) existed as a number, not as code: a 15 s PayFast held every slot and the circuit
   never opened; and once enforced, the breaker's 10 s window could not see 10 s timeouts at all;
3. search's projection dropped or mis-ordered DELTA events: 330 of 720 arrival orders ended wrong;
4. a payload that broke its contract failed as a TypeError — classified transient, retried, or (the saga)
   redelivered forever;
5. two alert conditions were true without an incident (record age on a quiet topic; retry wait queues "without
   consumers"), and the slow-PSP case had no alert at all;
6. ADR-023's 80 % connection rule was a review step, not a check;
7. kfake's removed broker kept its client connections (the Part 37 open question), a lab artifact.

## Decision

1. **Failure drills on the real stack, with invariants** (`labs/part-38/failure-lab.js`): one scenario per run, the
   same shape (baseline, inject, recover, drain), the same six invariants. A scenario is "handled" only if the
   invariants hold after the drain — HTTP 2xx during the fault is not the test.
2. **Business-key idempotency also for late commands:** a handler checks the effect that makes the command
   pointless (a SALE for the order) — not only "is there something to do now". Saga re-sends are normal.
3. **Call budgets are enforced at the port**, whatever adapter is behind it (`PSP_CALL_TIMEOUT_MS` in
   `psp-circuit.js`); a timeout is "outcome unknown" (retry with the same idempotency key, reconciliation).
4. **A breaker's window is ≥ 3 × the call timeout** (`assertWindowCoversCall`, enforced at construction). Longer
   dilutes the error rate with pre-incident successes; the PSP window is 30 s.
5. **A broken contract is poison:** every Kafka consumer validates the payload against its declared version first
   (`withContractValidation`, tolerant of extra fields and unknown types). Units and meaning (cents vs euros) are not
   schema-checkable; they stay a review and reconciliation concern.
6. **Projections are order-insensitive by construction:** full-state events win by version; a delta applies only on
   version − 1, otherwise it is retried later (retry topics); deltas that duplicate a full-state event are ignored.
   A permutation test (all arrival orders) is the evidence.
7. **Alerts are judged by the drills:** an alert condition that is true without an incident is fixed or deleted;
   a failure with no early alert gets one on its leading signal (PSP latency, circuit open).
8. **The connection budget is a CI check** (`check:connections`): HPA max + rolling-update surge, full pools, jobs,
   reserved connections ≤ 80 % of max_connections per instance.
9. **Diagnostics are part of the scenario:** heap-snapshot diff for memory growth, thread-pool latency for CPU work
   off the event loop, DLQ groups by fingerprint before any replay.

## Alternatives considered

- **Chaos tooling in production (Litmus, Chaos Mesh, AWS FIS) first.** Valuable later; without invariants and a lab
  that reproduces a finding in minutes, a production experiment produces a graph and no fix. Staging GameDays use
  the same scenarios (ADR-034).
- **Fix each finding where it showed up only.** Rejected: each had a general form (budgets as comments, deltas
  treated like state, TypeErrors as transient) that would come back in the next service.
- **Producer-side runtime validation instead of consumer-side.** Producers validate strictly in tests (Part 14); at
  runtime a strict check could take checkout down for an additive field. The consumer side protects against every
  producer, including old versions and replays.

## Consequences

- ✅ Eighteen scenarios measured on the real stack: six held as designed (database, Redis, duplicate events, consumer
  crash, 20x spike, and duplicate payment for one key), nine led to a fix or a new check, three are methods and budgets
  (memory, CPU, latency).
- ✅ A payment slowdown is visible in minutes (PaymentPspSlow) and contained (timeout → circuit → paused consumers).
- ❌ Out-of-order deltas now cost retries (360 in the lab's 720 orders) and need product-service's version to grow
  by exactly one per event — a contract product-service must keep (documented in the projection).
- ❌ The circuit opens later than a naive reading suggests (≈ 30 s after the onset in the lab): bounded concurrency
  means few new calls during a slowdown, so the error rate climbs slowly.
- ❌ The lab is one machine: no network partitions between AZs, no real broker replication, kfake not Kafka.

## Revisit when

- A service adds a new consumer or projection (permutation test and contract guard in the same PR).
- HPA limits or instance classes change (`check:connections` says by how much).
- The real PayFast adapter lands (its HTTP timeout must be below the port's budget).
- Staging GameDays run these scenarios against MSK, Amazon MQ and RDS (record the evidence in drills.json).
