#!/usr/bin/env node
/**
 * Part 11 lab B — a consumer group growing and shrinking: who owns which partition?
 *   KAFKA_BROKERS=localhost:9092 node labs/part-11/consumer-group-lab.js [cooperative-sticky|range]
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { createKafka } from '@shopflow/messaging';

const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const assignor = process.argv[2] ?? 'cooperative-sticky';
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const kafka = createKafka({ brokers, clientId: 'lab-11b', logger: quiet });
const admin = kafka.admin();
await admin.connect();
const topic = `lab.group-${Date.now()}.v1`;
const PARTITIONS = 6;
await admin.createTopics({ topics: [{ topic, numPartitions: PARTITIONS, replicationFactor: Math.min(3, brokers.length) }] });
const groupId = `lab-group-${Date.now()}`;

const owned = new Map();     // member → Set(partition)
const moves = [];
function member(name) {
  owned.set(name, new Set());
  const c = kafka.consumer({
    'partition.assignment.strategy': assignor,
    rebalance_cb: (err, assignment) => {
      const parts = assignment.map((a) => a.partition);
      if (err.code === -175) { parts.forEach((p) => owned.get(name).add(p)); moves.push(`${name} +[${parts}]`); }
      if (err.code === -174) { parts.forEach((p) => owned.get(name).delete(p)); moves.push(`${name} -[${parts}]`); }
    },
    kafkaJS: { groupId, fromBeginning: true, autoCommit: false },
  });
  return {
    async start() { await c.connect(); await c.subscribe({ topics: [topic] }); await c.run({ eachMessage: async () => {} }); },
    async stop() { await c.disconnect(); owned.delete(name); },
  };
}
const show = (title) => {
  console.log(`\n${title}`);
  console.log(`  moves: ${moves.splice(0).join('  ') || '(none)'}`);
  for (const [name, parts] of owned) console.log(`  ${name}: [${[...parts].sort((a, b) => a - b).join(', ')}]`);
};

console.log(`topic ${topic}: ${PARTITIONS} partitions, assignor = ${assignor}`);
const members = [];
for (const name of ['m1', 'm2', 'm3']) {
  const m = member(name);
  members.push(m);
  await m.start();
  await sleep(9_000);
  show(`after ${name} joined`);
}
await members[1].stop();
await sleep(9_000);
show('after m2 LEFT (graceful)');
const extra = [];
for (let i = 4; i <= 8; i += 1) { const m = member(`m${i}`); extra.push(m); await m.start(); }
await sleep(8_000);
show('after m4..m8 joined (7 members, 6 partitions)');
for (const m of [members[0], members[2], ...extra]) await m.stop();
await admin.deleteTopics({ topics: [topic] });
await admin.disconnect();
