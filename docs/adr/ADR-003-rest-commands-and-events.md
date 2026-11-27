# ADR-003: Synchronous REST only for answers needed now; commands for work; events for facts

- **Status:** Accepted — Part 7 (the rule was applied in Parts 7–8 and the catalog since Part 5; this file was written in Part 41)
- **Deciders:** platform, all service teams
- **Related:** ADR-001 (Kafka for events, RabbitMQ for commands), ADR-010 (gateway), ADR-016 (saga), ADR-021 (resilience), ADR-036 (sync chain ≤ 2), `docs/architecture/catalog.yaml`

## Context

Services must talk. Every synchronous call couples the caller's availability and latency to the callee's
(Part 7: availability multiplies, latency adds); every message adds eventual consistency and a broker to
operate (Part 8). ShopFlow needs one rule that says which to use, so the choice is not made call by call.

## Options

| Option | Fit | Cost |
|---|---|---|
| A. REST everywhere | simple to read and debug | every dependency on the request path; cascades (Part 25) |
| B. Events everywhere (choreography) | maximal decoupling | the checkout process exists nowhere as code (Part 40.7); queries over events are awkward |
| C. **By intent:** REST for a question that must be answered before we can reply; a command for work one receiver must do; an event for a fact others may react to | each tool where it fits | three mechanisms to know |

## Decision

Option C.
- **REST (synchronous):** queries and decisions the caller cannot reply without — checkout's prices
  (`GET /internal/prices`, batched), the gateway's routing. At most 1 synchronous dependency per service and a
  chain of at most 2 hops from the edge (catalog rule, Part 40 test). Every call has a deadline, retry budget and
  circuit (ADR-021).
- **Commands (RabbitMQ):** work with one receiver whose result matters (`ReserveInventory`, `ProcessPayment`);
  sent through the outbox; replies come back as events.
- **Events (Kafka):** facts in the past tense (`OrderConfirmed`), any number of consumers, replayable.

## Consequences

- ✅ Checkout depends synchronously only on product-service; inventory, payment, the brokers can be down and
  checkout still answers 202 (Part 38.1, 38.14).
- ✅ The event map is the system's documentation — and must be true (ADR-036 test).
- ❌ Eventual consistency in the UI ("processing", search catching up).
- ❌ Three mechanisms, two brokers (ADR-001's own trade-off; Part 40.14 questions it at today's scale).

## Revisit when

- A second synchronous dependency is proposed for any service, or a 3rd hop on the request path.
- A read on the request path could be served from a replicated projection instead (each cross-service read above 50 req/s at peak is a candidate).
- One broker is dropped (ADR-001): commands and events then share a transport, the rule stays.
