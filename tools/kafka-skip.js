#!/usr/bin/env node
/**
 * Part 39.2 — move a STOPPED consumer group past ONE poison record that blocks a partition.
 *
 * Blocking consumers (the checkout saga, ADR-014) stop a partition on a poison record on purpose: every order on
 * that partition waits, every other partition carries on. When the record cannot be processed by any fixed
 * version (it is garbage, not a bug in us), the way out is to skip exactly that record:
 *
 *   KAFKA_BROKERS=... node tools/kafka-skip.js <groupId> <topic> <partition> <offset> --confirm
 *
 * Safety: the group must have no active members (stop the workers), and its committed offset on that partition
 * must be EXACTLY <offset> — i.e. the group is stuck on this record and nothing else is skipped. The record stays in
 * the topic until retention: write its coordinates into the incident before you run this.
 */
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createKafka } from '@shopflow/messaging';

export async function skipRecord(kafka, admin, { groupId, topic, partition, offset }) {
  const [group] = (await admin.describeGroups([groupId])).groups;
  if (group && group.members.length > 0) throw new Error(`group ${groupId} has ${group.members.length} active member(s) — stop them first`);
  const committed = (await admin.fetchOffsets({ groupId, topics: [topic] }))
    .find((t) => t.topic === topic)?.partitions.find((p) => p.partition === partition)?.offset;
  if (String(committed) !== String(offset)) {
    throw new Error(`group ${groupId} is at offset ${committed} on ${topic}[${partition}], not ${offset} — refusing to skip anything else`);
  }
  const next = (BigInt(offset) + 1n).toString();
  const consumer = kafka.consumer({ kafkaJS: { groupId, autoCommit: false } });
  await consumer.connect();
  try {
    await consumer.commitOffsets([{ topic, partition, offset: next }]);
  } finally {
    await consumer.disconnect();
  }
  return { topic, partition, skipped: String(offset), committed: next };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { confirm: { type: 'boolean', default: false } } });
  const [groupId, topic, partition, offset] = positionals;
  const brokers = process.env.KAFKA_BROKERS?.split(',');
  if (!brokers || !groupId || !topic || partition === undefined || offset === undefined) {
    console.error('usage: KAFKA_BROKERS=... node tools/kafka-skip.js <groupId> <topic> <partition> <offset> --confirm');
    process.exit(1);
  }
  if (!values.confirm) {
    console.error(`would skip ${topic}[${partition}]@${offset} for ${groupId}. Record the coordinates in the incident, then add --confirm.`);
    process.exit(1);
  }
  const quiet = { info() {}, warn() {}, error: (o, m) => console.error(m), debug() {} };
  const kafka = createKafka({ brokers, clientId: 'kafka-skip-cli', logger: quiet, tls: process.env.KAFKA_TLS === 'true', tlsCaFile: process.env.KAFKA_TLS_CA_FILE });
  const admin = kafka.admin();
  await admin.connect();
  try {
    console.log(JSON.stringify(await skipRecord(kafka, admin, { groupId, topic, partition: Number(partition), offset })));
  } finally {
    await admin.disconnect();
  }
}
