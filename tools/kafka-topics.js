#!/usr/bin/env node
/**
 * Create the catalog's Kafka topics (dev/CI). Production topics are managed as code (Part 34).
 *   KAFKA_BROKERS=localhost:9092 node tools/kafka-topics.js --replication-factor 1   # single-broker compose
 */
import { parseArgs } from 'node:util';
import { createKafka, ensureTopics, TOPICS } from '@shopflow/messaging';

const { values } = parseArgs({ options: { 'replication-factor': { type: 'string' } } });
const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const quiet = { info() {}, warn() {}, error: (o, m) => console.error(m), debug() {} };
const admin = createKafka({ brokers, clientId: 'kafka-topics-cli', logger: quiet, tls: process.env.KAFKA_TLS === 'true', tlsCaFile: process.env.KAFKA_TLS_CA_FILE }).admin();
await admin.connect();
try {
  const rf = values['replication-factor'] ? Number(values['replication-factor']) : undefined;
  const created = await ensureTopics(admin, { replicationFactor: rf });
  for (const name of Object.keys(TOPICS)) console.log(`${created.includes(name) ? 'created ' : 'exists  '} ${name} (${TOPICS[name].partitions} partitions)`);
} finally {
  await admin.disconnect();
}
