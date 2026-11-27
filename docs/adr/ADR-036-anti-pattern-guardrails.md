# ADR-036: Anti-pattern guardrails — measure the code, not the declaration; rules for what is always wrong, triggers for what needs a decision

- **Status:** Accepted — Part 40. Amends ADR-007 (upkeep trigger) and ADR-023 (PgBouncer trigger)
- **Deciders:** platform, service owners
- **Related:** ADR-001 (Kafka and RabbitMQ), ADR-005 (database per service), ADR-007 (EKS), ADR-010 (gateway),
  ADR-015 (contracts), ADR-016 (saga), ADR-021 (resilience), ADR-023 (database baseline), ADR-035 (failure handling),
  `tools/architecture-smells.js`, `tools/check-architecture.js`, `docs/architecture/catalog.yaml`

## Context

`tools/check-architecture.js` (Part 5) checks the DECLARED architecture: the catalog's owners, databases, sync
dependencies, event consumers. Nothing checked that the code agreed. Part 40 measured fourteen anti-patterns on the
code itself and found:

- **the catalog was wrong:** reporting-service was listed as a consumer of four `Payment*` events since Part 11 and has
  never subscribed to the payments topic; search ignores `ProductPriceChanged` since Part 38.16;
- **no shared database, no business logic in packages, a sync chain of two hops, one saga, retries ≤ 2 per request**;
- **lockstep through packages:** Part 38 changed the code of five services and, through three packages, affected all
  nine; the book releases the four images under one version;
- **two questionable boundaries** (notification-service: no data, one sender; the business topology — every queue and
  topic name — inside `@shopflow/messaging`);
- **scale vs. machinery:** peak 5.6 orders/s and 0.71 MB/s against two brokers and EKS run by two people part-time.

## Decision

1. **Measure the code** with `tools/architecture-smells.js` (size, shared packages, cross-database SQL, configured vs
   declared sync calls and the longest chain, event coupling, unconsumed and silently-consumed events, lockstep since
   a ref). It reports; it does not fail.
2. **Rules** — what is always wrong — are tests (`tools/test/architecture-smells.test.js`, CI): no service names a
   table only another service creates; every configured `*_SERVICE_URL` is a declared sync dependency (gateway
   excepted) and the chain from the edge is ≤ 2; services coupled both ways only as command/reply; every declared
   consumer names the event in its code, and every unconsumed event has a justification.
3. **Decisions with triggers**, not changes now:
   - notification-service: decide merge-into-order-service vs separate BEFORE it is deployed to Kubernetes;
   - business topology in `@shopflow/messaging` (`QUEUES`, `TOPICS`): move to the owning services when a second team
     adds its own queue;
   - `ProductPriceChanged`: remove if it has no consumer by 2027-06; `PaymentInitiated`: candidate for removal
     (deprecate like an API, Part 36);
   - EKS (ADR-007): revisit when cluster upkeep (version upgrades, add-ons, node images) exceeds 10 % of the platform
     team's time — count it;
   - PgBouncer (ADR-023): required before `check:connections` headroom falls below one HPA's worth of pods.
4. **Package changes stay backward-compatible**; a breaking change is a new major that services adopt on their own
   schedule. No business rules in packages.
5. **Every component and every "no" has a written reason** (an ADR), and once a year each ADR's "revisit when" is read
   against the numbers ("what breaks, and for whom, if we remove it today?").

## Alternatives considered

- **Fail CI on size or shared-code thresholds.** Rejected: a small service can be right (reporting), and a number like
  "39 % shared" is a question, not a defect. Rules only for what is always wrong.
- **Generate the catalog from the code.** Attractive for consumers and sync calls, but the catalog also holds intent
  (owners, justifications, PII, retention). Both, compared, is the safer source of truth.
- **Refactor now** (merge notification, move the topology, drop a broker). Each is a large change with a real cost and,
  at ShopFlow's purpose (teaching), a real loss; the triggers say when the trade turns.

## Consequences

- ✅ The event map is true again, and stays true by test.
- ✅ Each "too early / too much" question has a number and a trigger instead of an opinion.
- ❌ The measurements are static (regex, config): a dynamic table name or an unusual env name can be missed.
- ❌ Honesty about scale: ShopFlow at its own numbers would start as a modular monolith (payment and search apart);
  the microservice shape is the book's subject, not a recommendation for a 5.6 orders/s shop.

## Revisit when

- A second team owns a service (topology, lockstep, release versions per service).
- notification-service or reporting-service is about to get production manifests.
- The yearly ADR review (first: 2027-11).
