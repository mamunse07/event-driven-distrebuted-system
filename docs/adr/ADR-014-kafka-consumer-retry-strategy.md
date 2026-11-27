# ADR-014: Kafka consumer retries — blocking by default, retry topics only for order-insensitive consumers

- **Status:** Accepted (Part 12). Amended by ADR-035 (Part 38: a broken contract is poison; "order-insensitive" needs a permutation test; the saga blocks, it does not park)
- **Deciders:** platform team
- **Related:** ADR-012 (RabbitMQ delayed retries), ADR-013 (Kafka client), Part 11.3

## Context

A Kafka partition is a log, not a queue: there is no per-record ack, so a failing record cannot simply
be set aside. Part 11 retried in place (blocking the partition) and SKIPPED poison records. Skipping
loses data silently; blocking forever stalls every later record of that partition.

## Options

| Option | Ordering | One bad record… | Fit |
|---|---|---|---|
| A. Blocking retry in place, forever | ✅ kept | stalls its partition (all keys in it) | only if every record must be processed in order and humans react fast |
| B. Blocking retry with a cap, then skip | ✅ until the skip | is lost | ❌ (Part 11 interim) |
| C. **Blocking retry with a cap, then DLT** | ✅ until parked; the parked key's later records go on without it | parked with its reason | order-dependent consumers (saga, Part 16) — the DLT is an incident |
| D. **Retry topics + DLT (non-blocking)** | ❌ a retried record is overtaken by later ones | waits in a tier, others continue | order-INsensitive consumers: idempotent upserts, version-guarded projections |
| E. D + "park the key" (later records of a key in retry follow it) | ✅ per key | only its key waits | needs a key-state store; revisit if needed |

## Decision

- **Default: blocking** (`createEventConsumer`): in-place retries with backoff, partition stays in order;
  a poison record BLOCKS the partition (logged, lag alert) unless the consumer passes an `onPoison`
  handler that parks it (option C — the saga consumers in Part 16 will).
- **`createRetryingConsumer`** (option D) for consumers whose handler is order-insensitive by
  construction: reporting `order_facts` (column-owning upsert) and the search indexer (version-guarded
  sides + CAS document). Tiers 1 s / 10 s / 60 s, then `<group>.dlt`.
- Poison is never skipped: it blocks (default) or goes to a DLT immediately.
- Retry and DLT topics belong to the consumer group (`<group>.retry-<n>`, `<group>.dlt`) so retries are
  never seen by other groups.
- A **backpressure gate** (downstream health) pauses partitions during an outage, so an outage does
  not push every record through all tiers into the DLT.

## Consequences

- ✅ No silent loss: every failed record is either retried, or parked with its reason and origin.
- ✅ A downstream outage costs lag, not DLT entries.
- ❌ Four extra topics per retrying group; DLT replay tooling must be run by humans.
- ❌ Choosing D for an order-dependent consumer would corrupt its state: the choice is reviewed per
  consumer ("is the handler correct under reordering?").

## Revisit when (Part 41)

- A consumer needs per-key ordering AND non-blocking retries (option E: a key-state store).
- A blocked saga partition stays stopped for more than 15 minutes more than once a quarter (Part 39.2: `tools/kafka-skip.js` is the manual path).
- More than 5 retrying groups (4 extra topics each).
