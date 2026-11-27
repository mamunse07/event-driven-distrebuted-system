# ADR-016: Checkout saga — orchestrated by order-service, state in order_db, timeouts by polling

- **Status:** Accepted — Part 16 (orchestration was assumed in Part 2.8; this records the implementation decisions). Amended by ADR-035 (Part 38: re-sent commands are idempotent by their effect; the oldest saga's age is the stuck signal)
- **Deciders:** checkout (owner), fulfilment, payments, platform
- **Related:** ADR-004 (saga, not 2PC), ADR-014 (Kafka retry strategy), `docs/architecture/checkout-saga.md`, Part 4.5 (timeout table)

## Context

ADR-004 chose a saga. Four questions remained:

- Who drives it?
- Where does its state live?
- How do timeouts fire?
- Where does the payment token wait between checkout and the payment step?

## Decisions

### 1. Orchestration, in order-service — not choreography, not a separate orchestrator service

| | Choreography | **Orchestration in order-service** | Separate orchestrator service | Workflow engine (Temporal) |
|---|---|---|---|---|
| Where the flow is written | Nowhere: the sum of subscriptions in 3 services | One file (`checkout-saga.js`) + one table | One service | Workflow code |
| "What state is order X in?" | Ask 3 services (lab: no one knows) | One row: `orders.status` + `checkout_sagas` | One service | Engine UI |
| A lost reply | Nobody notices (lab: order PENDING forever, customer charged) | Deadline → status query → surfaces | Same | Same |
| New step (fraud check) | Changes another team's service (payment) | Changes the process owner + the new service | Same | Same |
| Coupling | Event cycle order → inventory → payment → inventory → order | order-service knows 4 commands; others know none of the flow | + one more service | + an engine to run (cluster, DB, upgrades) |
| Fits Part 2's ownership | Ordering owns the policies, but none of the code | ✅ Ordering owns policy and code | Ownership split | ✅ |

Choreography stays the right tool for **reactions that are not part of the transaction**:
search indexing, reporting, and any future consumer of order events.
The customer notification is a command (`NotificationRequested`): the saga's best-effort step 6. Those never decide whether an order exists.

### 2. State: `orders.status` (business) + `checkout_sagas` (technical), one transaction per step

- What the saga awaits is **derived** from the business state (`awaitingFor`), never stored independently.
- Each reply is handled by: inbox row + order lock + state change + saga row + outbox, all in **one local transaction**.
  A crash leaves either all of it or none of it (tested).

### 3. Timeouts: a polling scheduler over `checkout_sagas.deadline_at` with `FOR UPDATE SKIP LOCKED`

- Considered: broker-delayed messages (RabbitMQ TTL queues, Part 10) and in-memory timers.
  - In-memory timers die with the process.
  - Delayed messages are written separately from the saga step (a second dual write), and they cannot be moved or cancelled.
- A deadline column is written in the step's own transaction. Moving it is an UPDATE.
  Several replicas poll safely (tested: 20 overdue sagas, two schedulers, each handled once).
- Payment timeout = **status query first** (re-send the same `ProcessPayment`; payment-service is idempotent per order), then cancel.
- Money that arrives after the cancel → `RefundPayment` (Part 4.5).

### 4. The payment token waits in `checkout_sagas.payment_token`, wiped after the payment step

- Part 4.8 listed RESTRICTED data stores as auth_db and in-flight `ProcessPayment`.
- The saga needs the token **after** the reservation reply (seconds to minutes later) and again for the
  status query. So order_db now holds it for at most the payment timeout (15 min + 1 min grace).
- The column is nulled on every transition out of `PENDING`/`AWAITING_PAYMENT`, and is never logged.
- At-rest encryption of this column: ~~Part 24~~ — Part 24 did not do it; **done in Part 28** (`payment_token_enc`,
  AES-256-GCM with the order id as associated data, ADR-024), as the book's expand-and-contract example.
- **Alternative for later:** authorize the card at checkout (PSP authorization hold), capture after the
  reservation. No token storage, but a two-step PSP flow and authorization expiry to manage.

## Alternatives considered (added in Part 41)

- **Choreography** (each service reacts to the previous one's event): built and compared in Part 16 — the process exists nowhere as code, timeouts and compensations are scattered (Part 40.7).
- **A separate orchestrator service:** rejected in the Part 0 roadmap (change 1) — it becomes a "God service" that every flow redeploys.
- **A workflow engine (Temporal, AWS Step Functions):** durable timers and retries for free, at the cost of a new runtime and its operations; revisit with more than 3 long-running processes.

## Consequences

- ✅ One place to read, test and change the checkout. 14 saga tests run on real PostgreSQL, plus a
  3-service end-to-end lab where every cross-database invariant holds.
- ✅ Lost replies, late replies, duplicates and crashes all have a defined, tested answer.
- ❌ order-service knows the command contracts of inventory and payment (it is their sender; the
  receivers own the contracts, ADR-015).
- ❌ RESTRICTED data in order_db for ≤ 16 min. Mitigated by wiping, Part 24 encryption, and the authorization-hold alternative.
- ❌ The scheduler polls (default 1 s). Fine for minute-scale timeouts; not a sub-second timer.

## When to revisit

- **More than ~3 long-running processes with timers, human steps or versioned flows** (returns,
  partial shipments, B2B approvals) → a workflow engine (Temporal) rather than one hand-written saga each.
- **Checkout latency matters more than now** (p50 placed → confirmed ≈ 0.5–1 s in the lab, dominated by relay polling) → Part 17's outbox publisher, before anything else.
- **A PSP with authorization holds is adopted** → drop the stored token (decision 4).
