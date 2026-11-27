# ADR-001: Kafka for domain events, RabbitMQ for commands

- **Status:** Accepted — first proposed in Part 3.5 (Stage 5), confirmed in Part 13 after both were built
- **Deciders:** platform team, with checkout, fulfilment and storefront
- **Related:** ADR-011 (quorum queues), ADR-012 (RabbitMQ retries), ADR-013 (Kafka client), ADR-014 (Kafka retries)

## Context

ShopFlow moves two kinds of messages (Part 8.1):

- **Commands** (`ReserveInventory`, `ProcessPayment`, `NotificationRequested`, …): one receiver, a reply
  matters, each message needs its own retry budget and dead-lettering, order is irrelevant
  (handlers are idempotent state machines).
- **Domain events** (`OrderConfirmed`, `ProductUpdated`, `StockLevelChanged`, …): several independent
  consumers that the producer does not know, per-entity order, and REPLAY (projection rebuilds,
  new consumers bootstrapping from history).

Volume is not a factor: ~0.71 MB/s and ~330 commands/s at flash-sale peak (Part 4.3) fit any option.

## Options

| | A. RabbitMQ only (queues + streams) | B. Kafka only | **C. Both** | D. Cloud-native (SQS/SNS + Kinesis/EventBridge) | E. PostgreSQL only (SKIP LOCKED queue + outbox + logical decoding) |
|---|---|---|---|---|---|
| Commands: per-message retry/DLQ | ✅ native (DLX, TTL wait queues) | ⚠️ retry topics; reordering, more topics, more code | ✅ RabbitMQ | ✅ SQS (redrive, visibility timeout) | ✅ simple; jobs + effect in one transaction |
| Events: many independent consumers | ⚠️ streams or a queue per consumer | ✅ consumer groups | ✅ Kafka | ✅ SNS fan-out / Kinesis | ❌ hand-built |
| Replay | ⚠️ streams (offset-based) | ✅ retention, offsets, timestamps | ✅ Kafka | ⚠️ Kinesis (limited retention), SQS none | ❌ |
| Per-key ordering | ⚠️ streams: single log per stream; single active consumer for queues | ✅ partition per key | ✅ Kafka | ✅ Kinesis shard / SQS FIFO group | ⚠️ manual |
| Ecosystem (schema registry, CDC/Debezium, connectors) | small | large | large | vendor-specific | — |
| Operations | one system | one system, more knobs | **two systems** | vendor-managed, vendor lock-in | none extra |
| Local dev / tests | easy | heavier | both | emulators (LocalStack) | trivial |

## Decision

**C — both, each where its model fits:** RabbitMQ (quorum queues, delayed retries, DLQs) for commands;
Kafka (RF 3, min ISR 2, idempotent producer, consumer groups) for domain events. Both behind
`@shopflow/messaging`, so services never touch a client library directly.

Evidence from building both (Parts 9–12):

- The same failure scenario (`labs/part-13/semantics-lab.js`): a RabbitMQ delayed retry reorders the
  failed message (`1,3,4,5,2`); Kafka with blocking retry keeps order (`1,2,3,4,5`); a subscriber added
  afterwards gets 0 messages from RabbitMQ and all 10 from Kafka.
- Kafka retry topics needed a consumer per tier, a producer, group-owned topics and a DLT tool
  (`retry-topics.js` + `dlt.js`, ~260 lines) — and they still reorder. The RabbitMQ equivalent (TTL wait
  queues + DLX + DLQ tool) is roughly 175 lines, built mostly on broker features.
- RabbitMQ has no answer for "a new projection wants last month's orders" without a stream or a
  second store.

## Consequences

- ✅ Each workload uses the model that fits it; neither is bent into the other's shape.
- ❌ Two brokers to run, secure, monitor, upgrade and learn — the largest cost of this decision.
  Mitigation: managed offerings for both in production (Part 34), one messaging library, one
  observability standard (Part 29).
- ❌ Two outbox destinations; the relay (Part 17) must route by message kind.
- ❌ Developers must know which kind a new message is. The catalog and fitness rules (R3–R9) make the
  choice explicit and reviewed.

## When to revisit

- **Team size or budget cannot carry two brokers** → B (Kafka only) with ADR-014's blocking retry for
  commands, or D on a single cloud.
- **Commands need replay or high fan-out** → move them to Kafka.
- **Event replay is never used in practice** (measured over 6–12 months) → RabbitMQ streams could replace Kafka. Not on Amazon MQ, which does not support streams (Appendix E): that path needs a self-managed RabbitMQ.
- **A much smaller system** (one team, < 5 services) → E: PostgreSQL queue + outbox is enough
  (`labs/part-13/pg-queue-lab.js`).
