#!/usr/bin/env node
/**
 * Replay: move a STOPPED consumer group back in the log (Part 11.6).
 *   KAFKA_BROKERS=... node tools/kafka-replay.js <groupId> <topic> --to earliest
 *   KAFKA_BROKERS=... node tools/kafka-replay.js <groupId> <topic> --to 2026-10-08T09:00:00Z
 * Only safe for an IDEMPOTENT consumer — every record after the new position is applied again.
 */
import { parseArgs } from 'node:util';
import { createKafka, resetGroupOffsets } from '@shopflow/messaging';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { to: { type: 'string' } } });
const [groupId, topic] = positionals;
const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers || !groupId || !topic || !values.to) {
  console.error('usage: KAFKA_BROKERS=... node tools/kafka-replay.js <groupId> <topic> --to earliest|<ISO time>');
  process.exit(1);
}
const to = values.to === 'earliest' ? 'earliest' : new Date(values.to);
if (to !== 'earliest' && Number.isNaN(to.getTime())) { console.error(`invalid --to ${values.to}`); process.exit(1); }
const quiet = { info() {}, warn() {}, error: (o, m) => console.error(m), debug() {} };
const kafka = createKafka({ brokers, clientId: 'kafka-replay-cli', logger: quiet, tls: process.env.KAFKA_TLS === 'true', tlsCaFile: process.env.KAFKA_TLS_CA_FILE });
const admin = kafka.admin();
await admin.connect();
try {
  const offsets = await resetGroupOffsets(kafka, admin, { groupId, topic, to });
  console.table(offsets);
  console.log(`group ${groupId} will re-read ${topic} from these offsets when its workers start again.`);
} finally {
  await admin.disconnect();
}
