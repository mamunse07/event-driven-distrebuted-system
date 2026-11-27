import { setTimeout as sleep } from 'node:timers/promises';
import { createEventConsumer } from './consumer.js';
import { PoisonMessageError } from '../rabbitmq/consumer.js';

/**
 * NON-BLOCKING retries for Kafka consumers: retry topics + a dead-letter topic (DLT).
 *
 *   main topic(s) ──fail──▶ <group>.retry-1 ──fail──▶ <group>.retry-2 ──fail──▶ … ──▶ <group>.dlt
 *        (group)            (group.retry-1,            (group.retry-2,
 *                            waits ≥ tiers[0])          waits ≥ tiers[1])
 *
 * The retry topics belong to the CONSUMER GROUP, not to the event's producer: a retry of
 * reporting-service must never be re-read by search-service. Names: `<groupId>.retry-<n>`, `<groupId>.dlt`.
 *
 * ⚠ Ordering: a record that goes to retry-1 is overtaken by later records with the same key on
 * the main topic. Use this only for consumers that do not depend on order (idempotent upserts,
 * version-guarded projections). Order-dependent consumers keep BLOCKING retry (createEventConsumer).
 *
 * Each tier waits by sleeping until `x-due-at` inside eachMessage; records in one tier have the
 * same delay, so they are already in due order (like RabbitMQ's per-tier wait queues, Part 10.3).
 * Tier delays must stay well below max.poll.interval.ms (5 min) — we cap them at 60 s.
 */
export const HEADER = {
  attempt: 'x-attempt',
  dueAt: 'x-due-at',
  originalTopic: 'x-original-topic',
  originalPartition: 'x-original-partition',
  originalOffset: 'x-original-offset',
  error: 'x-error',
  failedAt: 'x-failed-at',
  deadReason: 'x-dead-reason',
};

export const retryTopicNames = (groupId, tiersMs) => ({
  retry: tiersMs.map((_, i) => `${groupId}.retry-${i + 1}`),
  dlt: `${groupId}.dlt`,
});

/** Retry/DLT topics: same partition count as each other (key → same partition = per-key order inside a tier). */
export async function ensureRetryTopics(admin, { groupId, tiersMs, partitions = 3, replicationFactor = 3, dltRetentionDays = 14 }) {
  const { retry, dlt } = retryTopicNames(groupId, tiersMs);
  const existing = new Set(await admin.listTopics());
  const missing = [...retry, dlt].filter((t) => !existing.has(t));
  if (missing.length === 0) return [];
  await admin.createTopics({
    topics: missing.map((topic) => ({
      topic,
      numPartitions: partitions,
      replicationFactor,
      configEntries: [
        { name: 'retention.ms', value: String((topic === dlt ? dltRetentionDays : 3) * 86_400_000) },
        { name: 'min.insync.replicas', value: String(Math.min(2, replicationFactor)) },
      ],
    })),
  });
  return missing;
}

const header = (message, name) => message.headers?.[name]?.toString();
const short = (text) => String(text ?? '').slice(0, 500);

/**
 * @param {{ kafka, groupId: string, topics: string[], handle: (envelope, meta) => Promise<any>,
 *           tiersMs?: number[], logger?, concurrency?: number, gate?: () => Promise<boolean>,
 *           inPlaceTries?: number }} options
 *   inPlaceTries: quick blocking retries (100 ms apart) before handing off — a 50 ms DB blip
 *   should not cost a trip through a retry topic.
 */
export function createRetryingConsumer({
  kafka, groupId, topics, handle, tiersMs = [1_000, 10_000, 60_000], logger = console,
  concurrency = 1, gate = null, inPlaceTries = 2,
}) {
  if (tiersMs.some((d) => d > 60_000)) throw new Error('retry tier delays must be ≤ 60 s (max.poll.interval.ms)');
  const names = retryTopicNames(groupId, tiersMs);
  const producer = kafka.producer({ partitioner: 'murmur2_random', kafkaJS: { idempotent: true, acks: -1 } });
  const stats = { handled: 0, retried: 0, deadLettered: 0 };

  async function forward(topic, meta, attempt, err, extra = {}) {
    const m = meta.message;
    const headers = { ...m.headers };
    delete headers[HEADER.dueAt];
    await producer.send({
      topic,
      messages: [{
        key: m.key,                                  // same key → same partition → per-key order within the tier
        value: m.value,                              // the original bytes, untouched
        headers: {
          ...headers,
          [HEADER.attempt]: String(attempt),
          [HEADER.originalTopic]: header(m, HEADER.originalTopic) ?? meta.topic,
          [HEADER.originalPartition]: header(m, HEADER.originalPartition) ?? String(meta.partition),
          [HEADER.originalOffset]: header(m, HEADER.originalOffset) ?? String(meta.offset),
          [HEADER.error]: short(err.message),
          [HEADER.failedAt]: new Date().toISOString(),
          ...extra,
        },
      }],
    });
  }

  /** attempt = how many times this record has been tried before this run (0 on the main topic). */
  const wrap = (attempt) => async (envelope, meta) => {
    let lastErr;
    for (let i = 0; i < inPlaceTries; i += 1) {
      try {
        const result = await handle(envelope, { ...meta, attempt });
        stats.handled += 1;
        return result;
      } catch (err) {
        lastErr = err;
        if (err instanceof PoisonMessageError) break;
        if (i < inPlaceTries - 1) await sleep(100);
      }
    }
    if (lastErr instanceof PoisonMessageError) {
      await forward(names.dlt, meta, attempt + 1, lastErr, { [HEADER.deadReason]: 'poison' });
      stats.deadLettered += 1;
      logger.error({ groupId, topic: meta.topic, offset: meta.offset, reason: lastErr.message }, 'poison → DLT');
      return null;
    }
    if (attempt < tiersMs.length) {
      const delay = Math.round(tiersMs[attempt] * (0.8 + 0.2 * Math.random()));
      await forward(names.retry[attempt], meta, attempt + 1, lastErr, { [HEADER.dueAt]: String(Date.now() + delay) });
      stats.retried += 1;
      logger.warn({ groupId, topic: meta.topic, offset: meta.offset, attempt: attempt + 1, delay, err: lastErr.message }, 'transient → retry topic');
    } else {
      await forward(names.dlt, meta, attempt + 1, lastErr, { [HEADER.deadReason]: 'retries-exhausted' });
      stats.deadLettered += 1;
      logger.error({ groupId, topic: meta.topic, offset: meta.offset, err: lastErr.message }, 'retries exhausted → DLT');
    }
    return null;
    // A failed forward() throws → the base consumer retries in place: never lose, at worst block.
  };

  // Invalid JSON / envelope → straight to the DLT, from any stage.
  const onPoison = async (err, meta) => {
    await forward(names.dlt, meta, Number(header(meta.message, HEADER.attempt) ?? 0) + 1, err, { [HEADER.deadReason]: 'poison' });
    stats.deadLettered += 1;
  };

  const main = createEventConsumer({ kafka, groupId, topics, handle: wrap(0), logger, concurrency, gate, onPoison, maxRetryMs: 30_000 });
  const tiers = names.retry.map((topic, i) => createEventConsumer({
    kafka, groupId: `${groupId}.retry-${i + 1}`, topics: [topic], logger, concurrency, gate, onPoison, maxRetryMs: 30_000,
    handle: async (envelope, meta) => {
      const wait = Number(header(meta.message, HEADER.dueAt) ?? 0) - Date.now();
      if (wait > 0) await sleep(wait);
      return wrap(i + 1)(envelope, meta);
    },
  }));

  return {
    name: `kafka-retrying-consumer:${groupId}`,
    stats,
    topics: names,
    consumers: [main, ...tiers],
    /** How old the newest record handled on the MAIN topic was — lag in time (Part 12.9). */
    get maxRecordAgeMs() { return main.maxRecordAgeMs; },
    async start() {
      await producer.connect();
      for (const c of [main, ...tiers]) await c.start();
    },
    async stop() {
      for (const c of [main, ...tiers]) await c.stop();
      await producer.disconnect();
    },
  };
}
