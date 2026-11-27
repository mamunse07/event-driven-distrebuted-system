# ADR-011: RabbitMQ work queues are quorum queues with a per-queue DLQ

- **Status:** Accepted (Part 9)
- **Deciders:** platform team, with checkout and fulfilment
- **Related:** ADR-001 (Kafka vs RabbitMQ, Part 13), Part 4.5 (commands go over RabbitMQ)

## Context

Every ShopFlow command (`ReserveInventory`, `ProcessPayment`, `CommitReservation`, …) is a step
in a business process. Losing one leaves an order stuck until a saga timeout. RabbitMQ 4.x has
three queue types: classic (one node, not replicated), quorum (Raft-replicated) and streams
(append-only log). Classic mirrored queues were removed in 4.0.

## Decision

1. Every work queue is a **quorum queue** (`x-queue-type: quorum`), durable, and gets its messages
   published as persistent with publisher confirms.
2. Every work queue `<q>` has a dead-letter queue `<q>.dlq`, reached through the `shopflow.dlx`
   direct exchange using routing key `<q>`.
3. The **consumer owns its queue**: it declares the queue, the DLQ and the bindings at startup.
   Producers only declare exchanges. Declarations are idempotent.
4. We do not use streams. Kafka covers replay and fan-out (ADR-001).

## Alternatives considered (added in Part 41)

- **Classic mirrored queues:** deprecated in RabbitMQ 3.x and removed in 4.0; no Raft, weaker guarantees on a node loss.
- **RabbitMQ streams:** replay and large fan-out, but consumers track offsets themselves and there is no per-message dead-lettering — the command semantics (one receiver, retry budget, DLQ) would be rebuilt by hand.
- **Amazon SQS:** managed and simple, but AWS-only, and the local/lab parity the book relies on (RabbitMQ in Compose and in the lab) would be lost.

## Consequences

- ✅ A command survives the loss of a minority of broker nodes (3-node cluster: 1 node may fail).
- ✅ Poison messages are parked and visible instead of looping forever or being lost.
- ✅ Quorum queues have a delivery limit (default 20 in 4.x), which acts as a safety net against
  infinite requeue loops.
- ❌ Each publish is confirmed only after a Raft majority has written it, so latency is higher than
  with classic queues (sub-millisecond becomes a few milliseconds). At 83 orders/s × 4 commands
  this does not matter.
- ❌ More disk and memory per queue. Quorum queues suit long-lived queues, not thousands of
  temporary ones (reply queues stay classic or exclusive if we ever add any).
- ❌ Some classic features are not available (for example per-message priorities beyond the
  simplified two levels, and non-durable queues). We do not need them.

## When to revisit

- A queue needs replay or many independent readers → use Kafka, not a stream.
- A single-node dev or CI broker → quorum queues still work with a cluster size of 1.
- Measured publish latency on the checkout path becomes a real problem (it won't at this scale).
