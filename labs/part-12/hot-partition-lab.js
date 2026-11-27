#!/usr/bin/env node
/**
 * Part 12 lab — a hot key (flash-sale SKU) on inventory.stock-events-like data.
 *
 * 6 000 StockLevelChanged-like records, 12 partitions, a consumer that spends 2 ms per record
 * (a DB upsert), 12 partitions handled concurrently. Three runs:
 *   uniform     : 600 SKUs, evenly spread
 *   hot key     : 50% of all records are ONE SKU (the flash-sale item) → one partition does half the work
 *   hot + conflate: same data, but each batch keeps only the LATEST record per SKU — valid because
 *                 stock events are version-guarded state, and only the newest state matters
 *
 *   KAFKA_BROKERS=localhost:9092 node labs/part-12/hot-partition-lab.js
 */
import { setTimeout as sleep } from 'node:timers/promises';
import kafkaJs from '@confluentinc/kafka-javascript';

const { Kafka, logLevel } = kafkaJs.KafkaJS;
const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const kafka = new Kafka({ kafkaJS: { brokers, logLevel: logLevel.NOTHING } });
const RECORDS = 6_000;
const PARTITIONS = 12;

const admin = kafka.admin();
await admin.connect();
const producer = kafka.producer();
await producer.connect();

async function run(label, keyFor, conflate) {
  const topic = `lab.hot-${Date.now()}.v1`;
  await admin.createTopics({ topics: [{ topic, numPartitions: PARTITIONS, replicationFactor: Math.min(3, brokers.length) }] });
  const versions = new Map();
  const messages = Array.from({ length: RECORDS }, (_, i) => {
    const sku = keyFor(i);
    const v = (versions.get(sku) ?? 0) + 1;
    versions.set(sku, v);
    return { key: sku, value: JSON.stringify({ sku, available: 1000 - v, stockVersion: v }) };
  });
  for (let i = 0; i < messages.length; i += 500) await producer.send({ topic, messages: messages.slice(i, i + 500) });
  const perPartition = (await admin.fetchTopicOffsets(topic)).map((o) => Number(o.high));

  const consumer = kafka.consumer({ kafkaJS: { groupId: `lab-hot-${Date.now()}`, fromBeginning: true, autoCommit: false } });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic] });
  let done = 0;
  let upserts = 0;
  const latest = new Map();
  const started = Date.now();
  await consumer.run({
    partitionsConsumedConcurrently: PARTITIONS,
    eachBatch: async ({ batch }) => {
      let work = batch.messages;
      if (conflate) {
        const last = new Map();
        for (const m of work) last.set(m.key.toString(), m);    // later records overwrite earlier ones
        work = [...last.values()];
      }
      for (const m of work) {
        await sleep(2);                                          // the DB upsert
        const doc = JSON.parse(m.value);
        if ((latest.get(doc.sku)?.stockVersion ?? 0) < doc.stockVersion) latest.set(doc.sku, doc);
        upserts += 1;
      }
      done += batch.messages.length;
      const lastOffset = batch.messages.at(-1).offset;
      await consumer.commitOffsets([{ topic, partition: batch.partition, offset: (BigInt(lastOffset) + 1n).toString() }]);
    },
  });
  while (done < RECORDS) await sleep(50);
  const seconds = (Date.now() - started) / 1000;
  await consumer.disconnect();
  await admin.deleteTopics({ topics: [topic] });
  const finalOk = [...versions].every(([sku, v]) => latest.get(sku)?.stockVersion === v);
  return {
    run: label,
    'records in busiest partition': Math.max(...perPartition),
    'records in quietest partition': Math.min(...perPartition),
    'DB upserts': upserts,
    'drain time (s)': seconds.toFixed(1),
    'final state correct': finalOk,
  };
}

const rows = [];
rows.push(await run('uniform (600 SKUs)', (i) => `SKU-${i % 600}`, false));
rows.push(await run('hot key (50% one SKU)', (i) => (i % 2 === 0 ? 'FLASH-SALE-TV' : `SKU-${i % 600}`), false));
rows.push(await run('hot key + conflation', (i) => (i % 2 === 0 ? 'FLASH-SALE-TV' : `SKU-${i % 600}`), true));
console.table(rows);
await producer.disconnect();
await admin.disconnect();
