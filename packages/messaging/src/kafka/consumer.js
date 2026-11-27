import { setTimeout as sleep } from 'node:timers/promises';
import { assertValidEnvelope } from '../envelope.js';
import { withConsumerSpan, gauge } from '@shopflow/observability';

/*
 * Part 29.4: age per partition — "how far behind real time is this consumer".
 * It complements offset lag (records behind), which the BROKER side reports (kafka:lag, a Kafka exporter):
 * 10 000 records behind is nothing at 5 000/s and an incident at 5/s; age says which.
 *
 * Part 38.17: computed when Prometheus scrapes, not when a record finishes. Set-on-handle had two blind spots,
 * both seen in the Part 38 lab: a STUCK handler kept its last small value (behind, reported as fine), and a
 * quiet topic kept the age of its last, old record forever (caught up, reported as behind — KafkaConsumerBehind
 * true from the first second, because a new group had read week-old catalog events). Now:
 *   a record in flight          now − its timestamp  (grows while the handler is stuck)
 *   paused by the gate          last age + time paused (behind, and getting more so)
 *   nothing to do for IDLE_MS   0                     (the client fetched nothing: it is at the end)
 *   otherwise                   age of the last record handled
 * Still blind: a client that cannot FETCH (broker trouble) with a backlog looks idle → 0. Broker-side lag
 * (kafka:lag) covers that; the two together are the signal.
 */
const IDLE_MS = 10_000;
const partitionsState = new Map();   // `${group}\0${topic}\0${partition}` → { inflightTs, lastAge, lastAt, pausedAt }
const recordAge = () => gauge({
  name: 'kafka_consumer_last_record_age_seconds', help: 'How far behind real time each partition is (see Part 38.17)',
  labelNames: ['group', 'topic', 'partition'],
  collect() {
    const now = Date.now();
    for (const [k, st] of partitionsState) {
      const [group, topic, partition] = k.split('\0');
      let age;
      if (st.inflightTs !== null) age = now - st.inflightTs;
      else if (st.pausedAt !== null) age = st.lastAge + (now - st.pausedAt);
      else if (now - st.lastAt > IDLE_MS) age = 0;
      else age = st.lastAge;
      this.set({ group, topic, partition }, Math.max(0, age) / 1000);
    }
  },
});
const stateOf = (group, topic, partition) => {
  const k = `${group}\0${topic}\0${partition}`;
  if (!partitionsState.has(k)) partitionsState.set(k, { inflightTs: null, lastAge: 0, lastAt: Date.now(), pausedAt: null });
  return partitionsState.get(k);
};
/** test hook: the value a scrape would report now */
export const recordAgeSnapshot = async () => (await recordAge().get()).values.map((v) => ({ ...v.labels, seconds: v.value }));
import { PoisonMessageError } from '../rabbitmq/consumer.js';

const ASSIGN = -175;   // librdkafka ERR__ASSIGN_PARTITIONS
const REVOKE = -174;   // librdkafka ERR__REVOKE_PARTITIONS

export function parseKafkaEnvelope(message) {
  let body;
  try {
    body = JSON.parse(message.value?.toString('utf8') ?? '');
  } catch {
    throw new PoisonMessageError('record value is not valid JSON');
  }
  try {
    return assertValidEnvelope(body);
  } catch (err) {
    throw new PoisonMessageError(err.message);
  }
}

/**
 * Event consumer for one consumer group — at-least-once, per-partition order preserved.
 *
 *   handler resolves  → commit offset+1 for that partition (manual commit; autoCommit off)
 *   transient error   → retry IN PLACE with backoff, up to maxRetryMs, then throw: the client
 *                       seeks back and redelivers. The partition is blocked meanwhile — that is
 *                       the price of ordering (Part 12 adds retry topics for the cases where
 *                       blocking is worse than reordering).
 *   PoisonMessageError → onPoison(err, meta). Default (Part 12, ADR-014): BLOCK — log an error and
 *                       throw, so the partition stops at the bad record and lag alerts fire. Nothing
 *                       is skipped silently. createRetryingConsumer parks it in a dead-letter topic.
 *
 * Backpressure (Part 12.4): `gate()` is asked before every record. When it says "not now"
 * (downstream DB unhealthy, circuit open) the partition is PAUSED and the consumer SEEKS back to
 * the record, so nothing is skipped and nothing burns retries; a timer re-asks the gate and resumes.
 *
 * Lag in TIME (Part 12.9): stats.maxRecordAgeMs = age of the newest record handled, per partition.
 *
 * Why not autoCommit: auto-commit commits on a timer, independent of whether eachMessage finished
 * — a crash after the commit but before the work = a lost event (Part 12.2 compares strategies).
 *
 * maxRetryMs must stay well below max.poll.interval.ms (default 5 min): a handler that blocks longer
 * is considered dead, its partitions are given to another member — a rebalance storm.
 */
export function createEventConsumer({
  kafka, groupId, topics, handle, logger = console,
  fromBeginning = true, concurrency = 1, maxRetryMs = 30_000, baseDelayMs = 200,
  assignor = 'cooperative-sticky', sessionTimeoutMs = 45_000,
  gate = null, gateCheckMs = 1_000,
  onPoison = null,
}) {
  const consumer = kafka.consumer({
    'partition.assignment.strategy': assignor,
    rebalance_cb: (err, assignment) => {
      const parts = assignment.map((a) => `${a.topic}[${a.partition}]`).join(', ');
      if (err.code === ASSIGN) logger.info({ groupId, partitions: parts }, 'partitions assigned');
      else if (err.code === REVOKE) logger.info({ groupId, partitions: parts }, 'partitions revoked');
    },
    kafkaJS: { groupId, fromBeginning, autoCommit: false, sessionTimeout: sessionTimeoutMs },
  });
  let running = false;
  const stats = { processed: 0, blockedOnPoison: 0, retries: 0, paused: false, recordAgeMs: {} };
  recordAge();                                    // registered with the first consumer, reported at scrape
  const paused = new Set();             // "topic:partition" paused by the gate
  let gateTimer = null;

  function watchGate() {
    if (gateTimer) return;
    gateTimer = setInterval(async () => {
      if (!(await gate().catch(() => false))) return;
      clearInterval(gateTimer);
      gateTimer = null;
      const list = [...paused].map((k) => { const i = k.lastIndexOf(':'); return { topic: k.slice(0, i), partitions: [Number(k.slice(i + 1))] }; });
      paused.clear();
      stats.paused = false;
      logger.info({ groupId, partitions: list.length }, 'downstream healthy again — resuming');
      consumer.resume(list);
    }, gateCheckMs);
  }

  async function defaultOnPoison(err, meta) {
    stats.blockedOnPoison += 1;
    logger.error({ groupId, ...meta, message: undefined, reason: err.message }, 'poison record — partition BLOCKED until fixed');
    await sleep(5_000);                     // the client redelivers the same record: avoid a hot loop
    throw err;
  }

  async function handleWithRetry(envelope, meta) {
    const started = Date.now();
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await handle(envelope, meta);
      } catch (err) {
        if (err instanceof PoisonMessageError) throw err;
        const delay = Math.min(10_000, baseDelayMs * 2 ** (attempt - 1)) * (0.8 + 0.2 * Math.random());
        if (Date.now() + delay - started > maxRetryMs) throw err;   // give up → client redelivers
        stats.retries += 1;
        logger.warn({ groupId, ...meta, attempt, err: err.message }, 'transient failure — retrying in place');
        await sleep(delay);
      }
    }
  }

  return {
    name: `kafka-consumer:${groupId}`,
    stats,

    async start() {
      await consumer.connect();
      await consumer.subscribe({ topics });
      running = true;
      await consumer.run({
        partitionsConsumedConcurrently: concurrency,   // > 1: several PARTITIONS in parallel, never two records of one
        eachMessage: async ({ topic, partition, message }) => {
          const meta = { topic, partition, offset: message.offset, key: message.key?.toString(), message };
          if (gate && !(await gate().catch(() => false))) {
            // Do NOT process, do NOT commit: pause this partition and rewind to this record.
            consumer.pause([{ topic, partitions: [partition] }]);
            consumer.seek({ topic, partition, offset: message.offset });
            const st = stateOf(groupId, topic, partition);
            if (st.pausedAt === null) st.pausedAt = Date.now();
            if (!paused.has(`${topic}:${partition}`)) logger.warn({ groupId, topic, partition }, 'downstream unhealthy — partition paused');
            paused.add(`${topic}:${partition}`);
            stats.paused = true;
            watchGate();
            return;
          }
          const st = stateOf(groupId, topic, partition);
          st.pausedAt = null;
          st.inflightTs = Number(message.timestamp);
          try {
            const envelope = parseKafkaEnvelope(message);
            // Part 29.6: the handler (and every query, every outbox row it writes) continues the producer's trace
            await withConsumerSpan(envelope, { system: 'kafka', destination: topic }, () => handleWithRetry(envelope, meta),
              { outcomeOf: (e) => (e instanceof PoisonMessageError ? 'poison' : 'redelivered') });
            stats.processed += 1;
            stats.recordAgeMs[`${topic}:${partition}`] = Date.now() - Number(message.timestamp);
          } catch (err) {
            if (!(err instanceof PoisonMessageError)) { st.inflightTs = null; throw err; }
            await (onPoison ?? defaultOnPoison)(err, meta);
          }
          st.lastAge = Date.now() - Number(message.timestamp);
          st.lastAt = Date.now();
          st.inflightTs = null;
          // Commit the NEXT offset to read: "everything up to and including this one is done".
          await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
        },
      });
    },

    /** Largest per-partition record age seen last — "how far behind in time" (Part 12.9). */
    get maxRecordAgeMs() { return Math.max(0, ...Object.values(stats.recordAgeMs)); },

    async stop() {
      if (!running) return;
      running = false;
      clearInterval(gateTimer);
      await consumer.disconnect();   // finishes the in-flight eachMessage, leaves the group (fast rebalance)
    },
  };
}
