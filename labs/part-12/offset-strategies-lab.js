#!/usr/bin/env node
/**
 * Part 12 lab — offset commit strategies under SIGKILL-style crashes, measured.
 *
 * 6 000 records. A consumer process runs and, at a random instant after it started receiving
 * records, is killed (process.exit(137), no cleanup) — 6 times — then runs to the end. The "side effect" of each record is a line
 * appended (synchronously) to a file. Afterwards: lost = never processed, duplicates = processed > 1.
 *
 *   KAFKA_BROKERS=localhost:9092 node labs/part-12/offset-strategies-lab.js
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import kafkaJs from '@confluentinc/kafka-javascript';

const { Kafka, logLevel } = kafkaJs.KafkaJS;
const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const kafka = new Kafka({ kafkaJS: { brokers, logLevel: logLevel.NOTHING } });
const RECORDS = 6_000;
const STRATEGIES = {
  'auto-commit (KafkaJS-style, 1 s)': { autoCommit: true },
  'manual, after each record': { autoCommit: false, commit: 'after', every: 1 },
  'manual, after every 100': { autoCommit: false, commit: 'after', every: 100 },
  'manual, BEFORE processing': { autoCommit: false, commit: 'before', every: 1 },
  'auto-commit + fire-and-forget handler': { autoCommit: true, fireAndForget: true },
};

// ---------------- child: one consumer process ----------------
if (process.argv[2] === 'child') {
  const [, , , name, topic, groupId, file, killAfterMs] = process.argv;
  const s = STRATEGIES[name];
  const consumer = kafka.consumer({
    kafkaJS: { groupId, fromBeginning: true, autoCommit: s.autoCommit, autoCommitInterval: 1_000, sessionTimeout: 6_000 },
  });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic] });
  const pending = new Map();
  let killArmed = false;
  const armKill = () => {                       // kill at a random instant AFTER records started flowing
    if (killArmed || Number(killAfterMs) === 0) return;
    killArmed = true;
    setTimeout(() => process.exit(137), Number(killAfterMs));
  };
  const work = async (value) => { await sleep(2); appendFileSync(file, `${value}\n`); };
  const commit = (topicName, partition, offset) => consumer.commitOffsets([{ topic: topicName, partition, offset: (BigInt(offset) + 1n).toString() }]);
  await consumer.run({
    partitionsConsumedConcurrently: 3,
    eachMessage: async ({ topic: t, partition, message }) => {
      armKill();
      const value = message.value.toString();
      if (s.fireAndForget) { setTimeout(() => work(value), 1_500); return; }       // returns before the (slow, async) work is done
      if (s.commit === 'before') await commit(t, partition, message.offset);
      await work(value);
      if (s.commit === 'after') {
        const n = (pending.get(partition) ?? 0) + 1;
        pending.set(partition, n);
        if (n % s.every === 0) await commit(t, partition, message.offset);
      }
    },
  });
  // Finished when the GROUP has committed everything (lag 0), plus a grace period for timers/auto-commit.
  const admin = kafka.admin();
  await admin.connect();
  for (;;) {
    await sleep(500);
    const ends = await admin.fetchTopicOffsets(topic);
    const committed = (await admin.fetchOffsets({ groupId, topics: [topic] }).catch(() => []))[0]?.partitions ?? [];
    const lag = ends.reduce((sum, e) => sum + Number(e.high) - Math.max(0, Number(committed.find((c) => c.partition === e.partition)?.offset ?? 0)), 0);
    if (lag === 0) break;
  }
  await sleep(1_500);
  await admin.disconnect();
  await consumer.disconnect();
  process.exit(0);
}

// ---------------- parent: run each strategy ----------------
const admin = kafka.admin();
await admin.connect();
const producer = kafka.producer();
await producer.connect();
const rows = [];
for (const name of Object.keys(STRATEGIES)) {
  const topic = `lab.offsets-${Date.now()}.v1`;
  await admin.createTopics({ topics: [{ topic, numPartitions: 3, replicationFactor: Math.min(3, brokers.length) }] });
  await producer.send({ topic, messages: Array.from({ length: RECORDS }, (_, i) => ({ key: `k${i % 30}`, value: String(i) })) });
  const file = join(tmpdir(), `offsets-lab-${Date.now()}.txt`);
  const groupId = `lab-offsets-${Date.now()}`;
  let crashes = 0;
  for (let round = 0; round < 20; round += 1) {
    // fire-and-forget: kill just after an auto-commit (1 s) — while the "committed" work is still pending
    const window = STRATEGIES[name].fireAndForget ? [1_050, 400] : [300, 2_700];
    const killAfter = crashes < 6 ? window[0] + Math.floor(Math.random() * window[1]) : 0;
    const r = spawnSync(process.execPath, [process.argv[1], 'child', name, topic, groupId, file, String(killAfter)], { stdio: 'ignore', env: process.env });
    if (r.status === 137) { crashes += 1; continue; }
    break;
  }
  const lines = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
  const counts = new Map();
  for (const l of lines) counts.set(l, (counts.get(l) ?? 0) + 1);
  rows.push({
    strategy: name,
    crashes,
    lost: RECORDS - counts.size,
    'duplicates (extra runs)': lines.length - counts.size,
  });
  rmSync(file, { force: true });
  await admin.deleteTopics({ topics: [topic] });
}
console.table(rows);
await producer.disconnect();
await admin.disconnect();
