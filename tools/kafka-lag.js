#!/usr/bin/env node
/**
 * Consumer lag per partition for a group.
 *   KAFKA_BROKERS=localhost:9092 node tools/kafka-lag.js reporting-service.order-facts.v1 ordering.order-events.v1
 */
import { createKafka, consumerLag } from '@shopflow/messaging';

const [groupId, ...topics] = process.argv.slice(2);
const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers || !groupId || topics.length === 0) {
  console.error('usage: KAFKA_BROKERS=... node tools/kafka-lag.js <groupId> <topic> [topic...]');
  process.exit(1);
}
const quiet = { info() {}, warn() {}, error: (o, m) => console.error(m), debug() {} };
const admin = createKafka({ brokers, clientId: 'kafka-lag-cli', logger: quiet, tls: process.env.KAFKA_TLS === 'true', tlsCaFile: process.env.KAFKA_TLS_CA_FILE }).admin();
await admin.connect();
try {
  const { total, partitions } = await consumerLag(admin, { groupId, topics });
  console.table(partitions);
  console.log(`total lag: ${total}`);
} finally {
  await admin.disconnect();
}
