# ADR-013: Kafka client — `@confluentinc/kafka-javascript`

- **Status:** Accepted (Part 11)
- **Deciders:** platform team
- **Related:** ADR-001 (Kafka for events, Part 13), Part 11.9

## Context

Every ShopFlow service that produces or consumes domain events needs a Kafka client for Node.js.
The client decides durability defaults, partitioner compatibility, rebalance behaviour and how much
of the protocol we can use (idempotent producer, transactions in Part 12, cooperative rebalancing).

## Options

| Option | For | Against |
|---|---|---|
| **KafkaJS** | Pure JavaScript, no native build, the API most Node.js tutorials use | Effectively unmaintained since 2023 (no releases); new Kafka features (KIP-848 rebalance protocol, newer APIs) will not arrive |
| **`@confluentinc/kafka-javascript`** | Maintained by Confluent; built on librdkafka (the C client behind most non-Java clients); offers a KafkaJS-compatible API, so KafkaJS knowledge transfers; idempotence, transactions, cooperative-sticky | Native addon: prebuilt binaries for common platforms, otherwise a C/C++ build; the KafkaJS-compatible layer is not complete (e.g. no admin "reset offsets", so we wrote `resetGroupOffsets`); librdkafka settings are a second configuration vocabulary |
| **`node-rdkafka`** | librdkafka, mature | Lower-level callback API; the Confluent client is its successor |
| **`@platformatic/kafka`** | Modern, pure TypeScript | Young; smaller production track record (re-evaluate later) |

## Decision

`@confluentinc/kafka-javascript`, used through its KafkaJS-compatible API, wrapped by
`@shopflow/messaging` (`createKafka`, `createEventProducer`, `createEventConsumer`). Services never
import the client directly, so a later switch touches one package.

Fixed settings in the wrappers: producer `acks=all`, idempotent, `murmur2_random` partitioner
(Java-compatible); consumer manual commit, `cooperative-sticky` assignor.

## Consequences

- ✅ Maintained client with librdkafka's battle-tested protocol implementation.
- ✅ Same key → same partition as Java/Kafka Streams producers (verified in a test against the Java formula).
- ❌ Native dependency: container images must match the prebuilt binary's platform (glibc vs musl — Part 31).
- ❌ Two configuration styles (`kafkaJS: {...}` and librdkafka properties); the wrapper hides both.

## When to revisit

- The KafkaJS-compatible layer blocks a feature we need → use the librdkafka-style API inside the wrapper.
- A pure-JS client reaches comparable maturity → prototype behind the same wrapper.
