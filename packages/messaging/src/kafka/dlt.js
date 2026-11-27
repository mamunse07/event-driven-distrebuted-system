import { randomUUID } from 'node:crypto';
import { retryTopicNames, HEADER } from './retry-topics.js';

/**
 * Kafka dead-letter topic (DLT) operations. Unlike a RabbitMQ DLQ, a DLT is a LOG: reading does
 * not remove anything. "Replayed" therefore means "the replay group's offset has passed it".
 *
 *   peek   — temporary group, from the beginning, up to the current end; commits nothing
 *   replay — group `<groupId>.dlt-replay`, continues where the previous replay stopped,
 *            re-publishes matching records into `<groupId>.retry-1` (due now)
 */
const header = (m, name) => m.headers?.[name]?.toString();
const summary = (m, partition) => ({
  partition,
  offset: m.offset,
  key: m.key?.toString(),
  eventType: header(m, 'event-type'),
  reason: header(m, HEADER.deadReason),
  error: header(m, HEADER.error),
  attempts: Number(header(m, HEADER.attempt) ?? 0),
  from: `${header(m, HEADER.originalTopic)}[${header(m, HEADER.originalPartition)}]@${header(m, HEADER.originalOffset)}`,
});

/** Read a topic from a group's position up to the end offsets taken at the start. */
async function readToEnd(kafka, admin, { topic, groupId, commit, onRecord, timeoutMs = 30_000 }) {
  const ends = await admin.fetchTopicOffsets(topic);
  const remaining = new Map(ends.filter((e) => Number(e.high) > Number(e.low)).map((e) => [e.partition, Number(e.high)]));
  const consumer = kafka.consumer({ kafkaJS: { groupId, fromBeginning: true, autoCommit: false } });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic] });
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const timer = setTimeout(() => finish(), timeoutMs);
  const check = () => { if ([...remaining.values()].every((v) => v <= 0)) finish(); };
  // A group that already passed some partitions' ends: nothing to wait for there.
  const committed = (await admin.fetchOffsets({ groupId, topics: [topic] }).catch(() => []))[0]?.partitions ?? [];
  for (const c of committed) if (Number(c.offset) >= (remaining.get(c.partition) ?? 0)) remaining.set(c.partition, 0);
  check();
  if (remaining.size === 0) finish();
  await consumer.run({
    eachMessage: async ({ partition, message }) => {
      const end = remaining.get(partition) ?? 0;
      if (Number(message.offset) >= end) return;                  // arrived after we started: next time
      const keep = await onRecord(message, partition);
      if (commit && keep !== false) await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
      if (Number(message.offset) + 1 >= end) { remaining.set(partition, 0); check(); }
    },
  });
  await done;
  clearTimeout(timer);
  await consumer.disconnect();
}

export async function peekKafkaDeadLetters(kafka, admin, { groupId, tiersMs, limit = 50 }) {
  const { dlt } = retryTopicNames(groupId, tiersMs);
  const rows = [];
  await readToEnd(kafka, admin, {
    topic: dlt, groupId: `${groupId}.dlt-peek-${randomUUID().slice(0, 8)}`, commit: false,
    onRecord: (m, p) => { if (rows.length < limit) rows.push(summary(m, p)); },
  });
  return rows;
}

/**
 * @param {{ filter?: (s) => boolean }} options  non-matching records are passed over (they stay in
 *   the DLT log; `peek` still shows them). Run AFTER the fix is deployed.
 */
export async function replayKafkaDeadLetters(kafka, admin, { groupId, tiersMs, filter = () => true }) {
  const { dlt, retry } = retryTopicNames(groupId, tiersMs);
  const producer = kafka.producer({ partitioner: 'murmur2_random', kafkaJS: { idempotent: true, acks: -1 } });
  await producer.connect();
  const result = { replayed: 0, passedOver: 0 };
  try {
    await readToEnd(kafka, admin, {
      topic: dlt, groupId: `${groupId}.dlt-replay`, commit: true,
      onRecord: async (m, p) => {
        if (!filter(summary(m, p))) { result.passedOver += 1; return true; }
        await producer.send({
          topic: retry[0],
          messages: [{ key: m.key, value: m.value, headers: { ...m.headers, [HEADER.dueAt]: String(Date.now()), [HEADER.attempt]: '1' } }],
        });
        result.replayed += 1;
        return true;
      },
    });
  } finally {
    await producer.disconnect();
  }
  return result;
}
