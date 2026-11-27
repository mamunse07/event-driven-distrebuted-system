import { messageIdOf, messageTypeOf } from '../envelope.js';

/**
 * Event producer for Kafka — the durability settings are not optional:
 *
 *   acks = all (-1)          the leader answers only after every IN-SYNC replica has the record;
 *                            with min.insync.replicas=2 a write survives one broker loss
 *   idempotent = true        broker de-duplicates producer RETRIES (producer id + sequence numbers),
 *                            so a timeout-and-retry inside the client cannot write a record twice
 *   partitioner = murmur2    same key → same partition as the Java client. The KafkaJS-compatible
 *                            API already defaults to it; librdkafka itself (and this library's
 *                            node-rdkafka-style API) defaults to consistent_random/CRC32, which maps
 *                            keys DIFFERENTLY (Part 11.7 lab). Explicit, so nobody "simplifies" it away.
 *
 * Idempotence covers the client's own retries only. A process that crashes after send() and sends
 * again after restart (outbox relay, Part 17) produces a duplicate — consumers dedupe by eventId.
 */
export function createEventProducer({ kafka, logger = console, deliveryTimeoutMs = 30_000 }) {
  const producer = kafka.producer({
    partitioner: 'murmur2_random',
    'linger.ms': 5,                       // small batching window; latency stays ~ms
    'compression.type': 'lz4',
    // Part 37 (labs/part-37/kafka-broker-loss-lab.js): librdkafka's default gives a send up to 300 s
    // (message.timeout.ms) — with a broker that stopped answering, 586 of 3 000 sends hung 5 minutes and the
    // outbox publisher, which waits for each batch, would have stood still that long. 30 s: the send fails,
    // the outbox row stays unpublished and is sent again (at-least-once; consumers deduplicate, Part 18).
    // null keeps the library default (the lab's comparison run).
    ...(deliveryTimeoutMs ? { 'message.timeout.ms': deliveryTimeoutMs, 'request.timeout.ms': Math.min(10_000, deliveryTimeoutMs) } : {}),
    kafkaJS: { idempotent: true, acks: -1 },
  });
  let connected = false;

  return {
    name: 'kafka-producer',
    async start() { await producer.connect(); connected = true; },
    async stop() { if (connected) await producer.disconnect(); connected = false; },

    /** @param {{ topic: string, key: string, envelope: object }[]} records */
    async send(records) {
      const byTopic = new Map();
      for (const { topic, key, envelope } of records) {
        if (!key) throw new Error(`event ${messageTypeOf(envelope)} has no partition key`);
        const list = byTopic.get(topic) ?? [];
        list.push({
          key,
          value: JSON.stringify(envelope),
          headers: {                      // routing/observability without parsing the body
            'event-type': messageTypeOf(envelope),
            'event-id': messageIdOf(envelope),
            ...(envelope.correlationId ? { 'correlation-id': envelope.correlationId } : {}),
            ...(envelope.traceparent ? { traceparent: envelope.traceparent } : {}),
          },
        });
        byTopic.set(topic, list);
      }
      const results = [];
      for (const [topic, messages] of byTopic) {
        results.push(...await producer.send({ topic, messages }));
      }
      logger.debug?.({ records: records.length }, 'events produced');
      return results;
    },
  };
}
