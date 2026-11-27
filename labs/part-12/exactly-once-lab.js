#!/usr/bin/env node
/**
 * Part 12 lab — Kafka transactions: consume → transform → produce, with crashes.
 *
 * 2 000 records in `in`. A processor reads each, writes a derived record to `out`, and is killed
 * at random moments (6 times). Two processors:
 *   plain        : produce, then commit the input offset (two separate steps)
 *   transactional: produce + input offset committed in ONE Kafka transaction (sendOffsets)
 * A read_committed reader then counts how many outputs each input produced.
 *
 *   KAFKA_BROKERS=localhost:9092 node labs/part-12/exactly-once-lab.js
 */
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import kafkaJs from '@confluentinc/kafka-javascript';

const { Kafka, logLevel } = kafkaJs.KafkaJS;
const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const kafka = new Kafka({ kafkaJS: { brokers, logLevel: logLevel.NOTHING } });
const RECORDS = 2_000;

if (process.argv[2] === 'child') {
  const [, , , mode, input, output, groupId, killAfterMs] = process.argv;
  const consumer = kafka.consumer({
    'isolation.level': 'read_committed',
    kafkaJS: { groupId, fromBeginning: true, autoCommit: false, sessionTimeout: 6_000 },
  });
  const producer = mode === 'transactional'
    ? kafka.producer({ kafkaJS: { transactionalId: `${groupId}-processor`, idempotent: true, maxInFlightRequests: 1 } })
    : kafka.producer({ kafkaJS: { idempotent: true } });
  await consumer.connect();
  await producer.connect();
  await consumer.subscribe({ topics: [input] });
  let armed = false;
  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      if (!armed && Number(killAfterMs) > 0) { armed = true; setTimeout(() => process.exit(137), Number(killAfterMs)); }
      const out = { key: message.key, value: `derived-${message.value}` };
      const next = (BigInt(message.offset) + 1n).toString();
      if (mode === 'transactional') {
        const tx = await producer.transaction();
        try {
          await tx.send({ topic: output, messages: [out] });
          await tx.sendOffsets({ consumer, topics: [{ topic, partitions: [{ partition, offset: next }] }] });
          await tx.commit();                       // output + input offset: both or neither
        } catch (err) {
          await tx.abort();
          throw err;
        }
      } else {
        await producer.send({ topic: output, messages: [out] });
        await consumer.commitOffsets([{ topic, partition, offset: next }]);   // a crash in between = duplicate
      }
    },
  });
  // Done when the group's committed offsets reach the end of `input`.
  const admin = kafka.admin();
  await admin.connect();
  for (;;) {
    await sleep(500);
    const ends = await admin.fetchTopicOffsets(input);
    const committed = (await admin.fetchOffsets({ groupId, topics: [input] }).catch(() => []))[0]?.partitions ?? [];
    if (ends.every((e) => Number(committed.find((c) => c.partition === e.partition)?.offset ?? -1) >= Number(e.high))) break;
  }
  await admin.disconnect();
  await consumer.disconnect();
  await producer.disconnect();
  process.exit(0);
}

async function countOutputs(topic) {
  const consumer = kafka.consumer({ 'isolation.level': 'read_committed', kafkaJS: { groupId: `lab-eos-reader-${Date.now()}`, fromBeginning: true } });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic] });
  const counts = new Map();
  let last = Date.now();
  await consumer.run({ eachMessage: async ({ message }) => { last = Date.now(); const v = message.value.toString(); counts.set(v, (counts.get(v) ?? 0) + 1); } });
  while (Date.now() - last < 4_000) await sleep(200);
  await consumer.disconnect();
  return counts;
}

const admin = kafka.admin();
await admin.connect();
const producer = kafka.producer();
await producer.connect();
const rows = [];
for (const mode of ['plain', 'transactional']) {
  const stamp = Date.now();
  const [input, output] = [`lab.eos-in-${stamp}.v1`, `lab.eos-out-${stamp}.v1`];
  await admin.createTopics({ topics: [input, output].map((topic) => ({ topic, numPartitions: 3, replicationFactor: Math.min(3, brokers.length) })) });
  await producer.send({ topic: input, messages: Array.from({ length: RECORDS }, (_, i) => ({ key: `k${i % 20}`, value: String(i) })) });
  let crashes = 0;
  for (let round = 0; round < 20; round += 1) {
    const kill = crashes < 6 ? 200 + Math.floor(Math.random() * 1_500) : 0;
    const r = spawnSync(process.execPath, [process.argv[1], 'child', mode, input, output, `lab-eos-${stamp}`, String(kill)], { stdio: 'ignore', env: process.env });
    if (r.status === 137) { crashes += 1; continue; }
    break;
  }
  await sleep(Number(process.env.SETTLE_MS ?? 0));   // optional: let open transactions time out first
  const counts = await countOutputs(output);
  const offsets = await admin.fetchTopicOffsets(output);
  rows.push({
    processor: mode,
    crashes,
    'inputs with 0 outputs': RECORDS - counts.size,
    'inputs with 2+ outputs': [...counts.values()].filter((n) => n > 1).length,
    'records visible (read_committed)': [...counts.values()].reduce((a, b) => a + b, 0),
    'log end offsets (sum)': offsets.reduce((s, o) => s + Number(o.high), 0),
  });
  await admin.deleteTopics({ topics: [input, output] });
}
console.table(rows);
console.log('\nlog end offsets > visible records: aborted transactions and transaction markers occupy offsets too.');
await producer.disconnect();
await admin.disconnect();
