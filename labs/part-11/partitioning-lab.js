#!/usr/bin/env node
/**
 * Part 11 lab A — keys, partitions and the partitioner. Needs a broker:
 *   KAFKA_BROKERS=localhost:9092 node labs/part-11/partitioning-lab.js
 */
import { randomUUID } from 'node:crypto';
import { createKafka, createEvent } from '@shopflow/messaging';

const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const quiet = { info() {}, warn() {}, error: (o, m) => console.error(m), debug() {} };
const kafka = createKafka({ brokers, clientId: 'lab-11a', logger: quiet });
const admin = kafka.admin();
await admin.connect();

const topic = `lab.partitioning-${Date.now()}.v1`;
await admin.createTopics({ topics: [{ topic, numPartitions: 12, replicationFactor: Math.min(3, brokers.length) }] });
const keys = Array.from({ length: 8 }, (_, i) => `ord_${1000 + i}`);

async function partitionsWith(partitioner) {
  const producer = kafka.producer({ partitioner, kafkaJS: { idempotent: true, acks: -1 } });
  await producer.connect();
  const map = {};
  for (const key of keys) {
    const envelope = createEvent({ id: randomUUID(), type: 'OrderCreated', occurredAt: new Date().toISOString(), producer: 'order-service', correlationId: 'lab', aggregateType: 'Order', aggregateId: key, payload: { orderId: key } });
    const [r] = await producer.send({ topic, messages: [{ key, value: JSON.stringify(envelope) }] });
    map[key] = r.partition;
  }
  await producer.disconnect();
  return map;
}

const murmur = await partitionsWith('murmur2_random');
const crc = await partitionsWith('consistent_random');
const again = await partitionsWith('murmur2_random');
console.table(keys.map((k) => ({ key: k, 'murmur2 (Java default)': murmur[k], 'murmur2 again': again[k], 'consistent_random (librdkafka\'s own default)': crc[k] })));
const differ = keys.filter((k) => murmur[k] !== crc[k]).length;
console.log(`\n${differ}/${keys.length} keys land on a DIFFERENT partition depending on the partitioner.`);
console.log('A Java producer and a Node producer writing the same key with different partitioners break per-key ordering.');

// Growing a topic moves keys: compare key → partition for 12 vs 16 partitions (Java formula).
const murmur2 = (buf) => { const m = 0x5bd1e995; let len = buf.length; let h = (0x9747b28c ^ len) | 0; let i = 0;
  while (len >= 4) { let k = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24); k = Math.imul(k, m); k ^= k >>> 24; k = Math.imul(k, m); h = Math.imul(h, m); h ^= k; i += 4; len -= 4; }
  switch (len) { case 3: h ^= buf[i + 2] << 16; case 2: h ^= buf[i + 1] << 8; case 1: h ^= buf[i]; h = Math.imul(h, m); } // eslint-disable-line no-fallthrough, default-case
  h ^= h >>> 13; h = Math.imul(h, m); h ^= h >>> 15; return h & 0x7fffffff; };
const sample = Array.from({ length: 10_000 }, (_, i) => `ord_${i}`);
const moved = sample.filter((k) => murmur2(Buffer.from(k)) % 12 !== murmur2(Buffer.from(k)) % 16).length;
console.log(`\nIf ordering.order-events.v1 grew from 12 to 16 partitions, ${(moved / 100).toFixed(1)}% of order ids would move to another partition.`);

await admin.deleteTopics({ topics: [topic] });
await admin.disconnect();
