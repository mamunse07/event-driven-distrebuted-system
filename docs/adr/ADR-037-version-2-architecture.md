# ADR-037: Version 2 architecture — a modular core and payment-service, one broker, one database engine, ECS Fargate

- **Status:** Proposed — Part 43. Not accepted: acceptance waits for the three launch blockers of the review
  (F-01, F-02, F-03), which V2 does not fix. On acceptance it changes ADR-001 (brokers), ADR-002 (MongoDB),
  ADR-005 (database per service → per deployable), ADR-007 (EKS) and ADR-016 (the saga's steps); each of those
  then records the change in its own status line.
- **Deciders:** architecture, platform, service owners
- **Related:** `docs/architecture/v2.md` (the shape and the migration), `docs/architecture/review/findings.yaml`
  (F-06, F-09, F-12, F-15, F-16, F-17), `docs/architecture/maturity.yaml` (`shopflow.v2`), ADR-006 (Redis), ADR-021
  (no cached prices), ADR-023 (database baseline), ADR-034 (DR), ADR-036 (guardrails)

## Context

The Part 43 review measured ShopFlow V1 against its own numbers (5.6 orders/s at peak, 83.3/s in a flash sale,
one team, two people part-time on the platform). Three patterns are built one level above what those numbers
need (service boundaries, messaging, platform; `tools/maturity.js`), and none below. The machinery has a price
that the review could count: 10 services in the catalogue (9 built), 9 databases on 2 engines, 2 brokers, 11
stores in the DR catalogue with 33 objectives, a three-service saga whose failure modes filled most of Part 38
and Part 39, and a checkout that fails whenever product-service fails (F-06).

The book built V1 at full size on purpose: every pattern in its complete form. A team running this business
would not. V2 is what this business should run, written down so the difference is a decision and not a habit.
The roadmap also promised two V2 items: a server-side (multi-device) cart and a pricing context.

## Decision

1. **Deployables: api-gateway, core, payment-service.** core is a modular monolith holding the bounded
   contexts order, inventory, catalogue, pricing (new), cart (new), customer (auth + user), search, reporting and
   notification as modules, each with its own PostgreSQL schema and an `api.js` as the only entry for other
   modules (the Part 40.12 fitness test, in CI). payment-service stays separate: it is the PCI scope, and its
   worker scales on the PSP, not on the shop.
2. **One database engine: PostgreSQL.** `core_db` (schema per module) and `payment_db`, each Multi-AZ with a
   synchronous standby (ADR-023). The catalogue moves from MongoDB to PostgreSQL (attributes as JSONB). Search
   runs on PostgreSQL full-text with one text-search configuration per shop language (german, french, english).
3. **One broker: RabbitMQ (Amazon MQ).** Between core and payment-service: `ProcessPayment`/`RefundPayment`
   commands and their replies, through each side's outbox, with quorum queues, delayed retries and a DLQ per
   queue (ADR-011, ADR-012). Inside core, module events go through core's outbox to in-process handlers — no
   broker. Kafka is removed: no consumer outside core needs replay, and search rebuilds from core's tables.
4. **Checkout:** one local transaction places the order and reserves stock; a payment command goes to
   payment-service; its reply commits or releases the reservation in another local transaction. One remote step
   instead of three; timeouts, re-sends and idempotency by effect (ADR-035) stay.
5. **Pricing in process.** The pricing module (price lists, EU VAT per country, promotions) answers checkout in
   the same process; ADR-021's rule "no cached prices" holds, and the network call it made fatal is gone.
6. **Cart in PostgreSQL, not Redis.** A server-side cart (multi-device) is a `cart` schema in core_db. ADR-006
   keeps Redis a cache and a rate limiter, never a source of truth; a cart a customer filled on another device
   is data the customer expects to find.
7. **Platform: ECS Fargate.** The same images (ADR-027), secrets from Secrets Manager, ALB in front, the same
   pipeline (ADR-031: affected builds, digests, signatures, canary by weighted target groups).
8. **Unchanged:** the edge (thin gateway, own auth module — ADR-010, ADR-019), contracts and their gates
   (ADR-015, ADR-033), resilience library (ADR-021), observability and SLOs (ADR-025, ADR-026), DR as code and
   drills (ADR-034), feature flags (ADR-032).

## Alternatives considered

| | A. Keep V1 | **B. V2 as decided** | C. One process including payment | D. Keep services, cut only the platform and a broker |
|---|---|---|---|---|
| Deployables | 9 services | **3** | 2 | 9 |
| Stores to recover | 11 | **4** | 2–3 | 10 |
| Brokers | 2 | **1** | 0 (database queue) | 1 |
| Remote steps in checkout | 3 | **1** | 0 (PSP only) | 3 |
| PCI scope | payment-service | **payment-service** | the whole core | payment-service |
| Migration cost | none | months, step by step | B plus the payment move | weeks |
| Fits the numbers (maturity) | 3 patterns over | **all fit** | messaging under-justified for the PSP worker's retries | service boundaries still over |

C would put card-adjacent code and the shop in one deployable and one PCI scope, and lose per-message retry
and DLQ for the money path. D removes the cheapest-to-remove machinery and keeps the expensive part: the saga
across services and the lockstep releases.

## Consequences

- Positive: the failure modes of Part 38.1 (re-send after commit across services), 38.16 (projection order
  across topics) and 39.2 (one poison reply blocking a Kafka partition) lose their cross-service form; the
  checkout no longer depends on a network call for prices (F-06); 4 stores to recover instead of 11.
- Negative: one large deployable — a bad core release takes every module down at once (the canary and the
  module fitness tests are the defence); module boundaries are enforced by tests instead of by networks, and
  tests can be switched off; the catalogue migration from MongoDB is real work with a backfill and a comparison.
- The launch blockers stay: V2 does not fix alert routing (F-01), untimed recovery (F-02), or a missing
  contract test on reply producers (F-03; V2 reduces its blast radius only).

## Revisit when

- A module of core needs ≥ 10× the others' load or its own compliance scope → split it out (maturity 1→2 trigger).
- More than 2 teams, or more than 3 modules that each change weekly on their own → service per context again.
- A consumer outside core needs to replay more than 30 days of events, or more than 3 consumers need one
  event stream → a log (Kafka) again.
- Search needs relevance tuning, facets over more than ~1 M products, or synonyms per language that
  PostgreSQL's configurations cannot express → OpenSearch (Part 44.4).
- More than ~10 deployables, or per-pod network policy is required by an auditor → Kubernetes again.
- The core release's canary fails more than 2 releases in 10 because of a module the release did not change →
  the monolith's coupling is costing more than the network did; reconsider the split.
