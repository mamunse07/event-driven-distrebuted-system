# ADR-012: Delayed retries through per-queue TTL wait queues

- **Status:** Accepted (Part 10)
- **Deciders:** platform team
- **Related:** ADR-011 (quorum queues + DLQ), Part 9.4 (immediate requeue problem)

## Context

In Part 9 a transient failure was answered with `nack(requeue=true)`: the message came back
immediately. During a 30-second PostgreSQL outage a consumer retried the same message hundreds of
times per second, and the quorum delivery limit (20) then dead-lettered messages that were
perfectly fine. We need retries that wait, back off, and stop after a budget that fits the caller's
timeout.

## Options

| Option | Verdict |
|---|---|
| 1. `nack(requeue=true)` | ❌ hot loop, no delay, no budget |
| 2. `setTimeout` in the consumer, then retry in-process | ❌ holds a prefetch slot for minutes; lost on crash; one stuck message blocks capacity |
| 3. `rabbitmq-delayed-message-exchange` plugin | ❌ community plugin, not available on every managed broker; delayed messages are kept on a single node (not replicated), and the plugin's own docs warn against large numbers of delayed messages |
| 4. One shared set of delay tiers (`wait.1s`, `wait.5s`, …) for all queues | ⚠️ fewer queues, but routing back needs a binding per (tier, queue), and per-queue visibility is lost |
| 5. **Per work queue, one wait queue per retry number** (`<q>.retry.<n>`): per-message TTL, dead-letter back via `shopflow.retry` with routing key `<q>` | ✅ chosen |

## Decision

- The consumer re-publishes a failed message to `shopflow.retry` / `<q>.retry.<n>` with
  `expiration` = the delay for retry n (with jitter), waits for the publisher confirm, then acks the
  original. The wait queue has no consumer; when the TTL expires the broker dead-letters the message
  to `shopflow.retry` with routing key `<q>`, which only `<q>` is bound to.
- The retry count lives in our own header `x-retry-count` (the quorum `x-delivery-count` resets on a
  re-publish, and `x-death` is broker-owned).
- Budgets are explicit lists per queue and must fit the caller's timeout (reserve ≈ 5 s against a 30 s
  saga step; release/commit ≈ 12.6 min; payment ≈ 2.6 min against 15 min).
- Wait queues are quorum queues with at-least-once dead-lettering.
- After the budget: DLQ with reason headers.

## Consequences

- ✅ No hot loop; the backoff is visible per queue in the management UI (`<q>.retry.3` depth).
- ✅ Survives consumer crashes and broker node loss (the waiting message is in a replicated queue).
- ❌ More queues: (retries + 2) per work queue, about 35 for ShopFlow today. That is fine for RabbitMQ;
  revisit (option 4) above roughly 50 work queues.
- ❌ Per-message TTL only expires at the queue head, so jitter inside one tier causes head-of-line delay of
  up to jitter × base. That's why the jitter is limited to 20% and each retry number has its own queue.
- ❌ Re-publish + ack is two steps: a crash in between produces a duplicate. The inbox absorbs it.
- ❌ Ordering across retries is not preserved (it never was with competing consumers).

## Revisit when (Part 41)

- A queue's retry budget no longer fits its caller's timeout after a change to either (today: reserve ≈ 5 s against a 30 s saga step; payment ≈ 2.6 min against 15 min).
- More than 10 000 messages wait in one wait queue (TTL head-of-line: a long delay at the head holds the short ones behind it).
- RabbitMQ 4.x offers delayed delivery natively on quorum queues, or ShopFlow leaves RabbitMQ (ADR-001).
