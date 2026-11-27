# ADR-015: Message contracts — JSON Schema in the repo, lock-file compatibility gate, Pact for consumer needs

- **Status:** Accepted — Part 14
- **Deciders:** platform team, with every service team that produces or consumes messages
- **Related:** ADR-001 (Kafka for events, RabbitMQ for commands), Part 4 (payload table, now superseded)

## Context

Until Part 13 a message's shape lived in three places that could drift apart: the producer's code
(`messages.js`), the consumer's zod parser, and a payload table in the Part 4 design doc. Nothing
failed when they disagreed. During this Part we found exactly that kind of drift (examples said
BDT while the business sells in EUR).

ShopFlow has 19 events and 6 commands, 7 services, one repository and several teams. Volume is low:
about 0.71 MB/s at flash-sale peak (Part 4.3). Events stay on Kafka for weeks and are replayed,
so a consumer must be able to read *old* messages as well as new ones.

## Options

| | A. Nothing (status quo) | **B. JSON Schema in the repo + lock + Pact** | C. Avro + Schema Registry | D. Protobuf + Schema Registry |
|---|---|---|---|---|
| Wire format change | none | none | binary, all producers and consumers | binary, all producers and consumers |
| Size, one OrderCreated (lab) | 571 B | 571 B | 229 B (40%) | 257 B (45%) |
| Size, gzip batch of 1 000 (lab) | ~16 B/msg | ~16 B/msg | ~15 B/msg | ~15 B/msg |
| Compatibility check | none | CI: `contracts:check`, modes per kind | registry, on register | registry, on register |
| Can a consumer read without the writer schema? | yes | yes (self-describing JSON) | **no** (lab: `trailing data`) | partly (unknown fields skipped, types not) |
| Field-level consumer needs | no | Pact | no (needs Pact too) | no (needs Pact too) |
| New infrastructure | none | none | registry cluster (HA, auth, backups) | registry cluster |
| Human-readable in DLQ/DLT tools, logs | yes | yes | needs tooling | needs tooling |

## Decision

**B.**

1. Each message type has one JSON Schema file per major version in
   `packages/contracts/schemas/{events,commands}/<Type>.v<N>.json`.
2. `schemas.lock.json` is the registry's history: every published revision with its sha256.
   `npm run contracts:check` fails CI if a schema changed without being recorded, or if the change
   breaks the mode for its kind:
   - events: **FULL_TRANSITIVE** (Kafka replays old data to new readers *and* new data to old readers)
   - commands: **BACKWARD_TRANSITIVE** (the receiver owns the contract and upgrades first; queues are drained, not replayed)
3. Producers validate STRICTLY (closed schema) in their contract tests. Consumers parse TOLERANTLY
   (unknown fields are ignored). This makes "add an optional field" provably safe (Part 14.2).
4. A breaking change creates a new major version (`OrderConfirmed.v2.json`). Consumers upcast old
   versions (`createUpcaster`). Expand/contract order: consumers learn v2 first, the producer switches last.
5. Consumers that care about specific fields publish **Pact** message pacts to `packages/contracts/pacts/`.
   order-service verifies all pacts naming it as provider against messages built by its real code.
6. Fitness rule R10: every catalog message has a contract file at its produced version.

## Consequences

- ✅ No new infrastructure and no change on the wire. Every DLQ, replay and lag tool from Parts 10–12 keeps working.
- ✅ Breaking changes fail a build, not production. The failure names the field and the mode.
- ✅ Pact catches what schemas cannot: "reporting needs `totalAmount`". This is a consumer need, not a schema rule.
- ❌ The repo is the registry, so this works only while producers and consumers build from one repository.
  A message read by another repo or another company needs a served registry.
- ❌ The compatibility checker in `compat.js` covers a keyword subset. Anything else is rejected as
  "unknown keyword". That is safe, but sometimes too strict.
- ❌ JSON costs about 2.5× the bytes of Avro for a single message. Batch compression removes most of
  that difference at ShopFlow's volume. This would no longer hold at much higher volume or with
  `compression.type=none`.

## When to revisit

- **A consumer outside this repository** (partner, data platform, another org) → run a schema registry
  (Confluent SR or Apicurio) and register the same JSON Schemas there. Our modes map 1:1 to its modes.
- **Throughput or storage cost of events matters** (measured broker egress or disk, not guessed) → Avro +
  registry. Order: registry first, then format.
- **gRPC is adopted for synchronous calls** (today REST, Part 7) → Protobuf for those APIs. Consider reusing the IDL for events.
- **Pacts multiply beyond what a directory can manage** (>~20 pacts, or `can-i-deploy` needed per environment) → Pact Broker.
