# ADR-004: One broker — RabbitMQ (Amazon MQ): quorum queues for events and commands; replay from the owner's outbox

- **Status:** Accepted — Appendix C (EventPass reference answer)
- **Deciders:** platform
- **Related:** `../architecture/catalog.yaml`, ShopFlow (two brokers, Part 13; quorum queues, Part 9; outbox, Part 17; Version 2, Part 43)

## Context

Events per second are small (orders 20/s at the largest on-sale; availability changes ≤ 100/s). Two needs: per-message
retry and a DLQ for the money path, and replay for discovery's read model and access-service's ticket issuance.
Three platform people.

## Decision

1. **RabbitMQ on Amazon MQ** only. Events go to a topic exchange per stream (`commerce.order-events.v1`, …) and from
   there to one **quorum queue per consuming service** (replicated ×3); payment commands to quorum queues with delayed
   retries and a DLQ (ShopFlow: quorum queues, Part 9; delayed retries, Part 10).
2. **No RabbitMQ streams:** Amazon MQ does not support them — creating a stream there loses data (Appendix E). A queue
   forgets a message once it is consumed, so **replay comes from the owner:** every outbox keeps published rows for
   30 days (`retentionDays` in the catalog), and a consumer that must rebuild asks the owner to re-publish a range from
   it, or rebuilds from the owner's API (ShopFlow V2's search rebuild, Part 43).
3. **Outbox and inbox in every service with a database** (ShopFlow: outbox, Part 17; idempotency, Part 18); one
   queue per consumer and a single active consumer keep per-queue order.

*Corrected in Appendix E.* The first version of this ADR (Appendix C) put events on RabbitMQ streams on Amazon MQ.
The version check of Appendix E found that Amazon MQ does not support streams.

## Alternatives considered

- **Kafka + RabbitMQ:** ShopFlow V1's answer, over-built at these numbers (ShopFlow Part 42.4).
- **Kafka only:** replay is native; the payment path needs retry topics or blocking retries (ShopFlow: consumer retries, Part 12).
- **PostgreSQL as the queue:** fine inside one database; four services consume across databases.
- **RabbitMQ streams on a self-managed RabbitMQ:** native replay, at the cost of running the broker ourselves with
  three platform people — the reason for a managed broker in the first place.

## Consequences

- One broker to run, upgrade and drill, managed by Amazon MQ (patch upgrades included from 3.13 on).
- Replay is a request to the owner, not a consumer's own offset rewind: re-publishing is idempotent because every
  consumer's inbox dedupes by message id.

## Revisit when

- Events exceed 5 000/s sustained, or more than 10 consumer groups read one stream → Kafka (managed) for events.
- A replay longer than 30 days, or more than 2 re-publish requests a quarter → a log (managed Kafka) for events.
