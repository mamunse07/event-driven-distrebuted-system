#!/usr/bin/env node
/**
 * Kafka dead-letter topic CLI (Part 12.3). Works on <groupId>.dlt of a retrying consumer.
 *   KAFKA_BROKERS=... node tools/kafka-dlt.js peek   reporting-service.order-facts.v1
 *   KAFKA_BROKERS=... node tools/kafka-dlt.js replay reporting-service.order-facts.v1 --reason retries-exhausted
 * Replay re-publishes into <groupId>.retry-1 (due now). Run it AFTER the fix is deployed.
 */
import { parseArgs } from 'node:util';
import { createKafka, peekKafkaDeadLetters, replayKafkaDeadLetters } from '@shopflow/messaging';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { reason: { type: 'string' }, type: { type: 'string' }, limit: { type: 'string', default: '50' } },
});
const [command, groupId] = positionals;
const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers || !['peek', 'replay'].includes(command) || !groupId) {
  console.error('usage: KAFKA_BROKERS=... node tools/kafka-dlt.js <peek|replay> <groupId> [--reason R] [--type T] [--limit N]');
  process.exit(1);
}
const TIERS_MS = [1_000, 10_000, 60_000];          // must match the worker's tiers (topic names depend on their count)
const quiet = { info() {}, warn() {}, error: (o, m) => console.error(m), debug() {} };
const kafka = createKafka({ brokers, clientId: 'kafka-dlt-cli', logger: quiet, tls: process.env.KAFKA_TLS === 'true', tlsCaFile: process.env.KAFKA_TLS_CA_FILE });
const admin = kafka.admin();
await admin.connect();
try {
  const filter = (s) => (!values.reason || s.reason === values.reason) && (!values.type || s.eventType === values.type);
  if (command === 'peek') {
    console.table((await peekKafkaDeadLetters(kafka, admin, { groupId, tiersMs: TIERS_MS, limit: Number(values.limit) })).filter(filter));
  } else {
    console.log(await replayKafkaDeadLetters(kafka, admin, { groupId, tiersMs: TIERS_MS, filter }));
  }
} finally {
  await admin.disconnect();
}
