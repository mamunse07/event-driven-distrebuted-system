// Part 12 — retry topics, DLT, backpressure gate. Needs a Kafka-protocol cluster (KAFKA_BROKERS).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createKafka, createEventProducer, createEventConsumer, createRetryingConsumer, ensureRetryTopics,
  peekKafkaDeadLetters, replayKafkaDeadLetters, consumerLag, createEvent, PoisonMessageError, recordAgeSnapshot,
} from '../src/index.js';

const BROKERS = process.env.KAFKA_BROKERS?.split(',');
const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe.skipIf(!BROKERS)('Kafka reliability (needs KAFKA_BROKERS)', { timeout: 90_000 }, () => {
  const kafka = createKafka({ brokers: BROKERS, clientId: 'reliability-test', logger: silent });
  const rf = BROKERS.length >= 3 ? 3 : 1;
  let admin;
  let producer;
  const tiersMs = [200, 400];
  const newTopic = async () => {
    const topic = `test.rel-${randomUUID().slice(0, 8)}.v1`;
    await admin.createTopics({ topics: [{ topic, numPartitions: 3, replicationFactor: rf }] });
    return topic;
  };
  const event = (orderId, payload = {}) => createEvent({
    id: randomUUID(), type: 'OrderCreated', occurredAt: new Date().toISOString(), producer: 'order-service',
    correlationId: `corr-${orderId}`, aggregateType: 'Order', aggregateId: orderId, payload: { orderId, ...payload },
  });
  const waitFor = async (predicate, timeoutMs = 30_000) => {
    const start = Date.now();
    while (!(await predicate())) {
      if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
      await sleep(100);
    }
  };
  const retrying = async (groupId, topic, handle) => {
    await ensureRetryTopics(admin, { groupId, tiersMs, replicationFactor: rf });
    const c = createRetryingConsumer({ kafka, groupId, topics: [topic], handle, tiersMs, logger: silent, inPlaceTries: 1 });
    await c.start();
    return c;
  };

  beforeAll(async () => {
    admin = kafka.admin();
    await admin.connect();
    producer = createEventProducer({ kafka, logger: silent });
    await producer.start();
  });
  afterAll(async () => {
    await producer?.stop();
    await admin?.disconnect();
  });

  it('a transient failure travels main → retry-1 → retry-2 and succeeds there, waiting at least the tier delay', async () => {
    const topic = await newTopic();
    const seen = [];
    let failures = 2;
    const c = await retrying(`g-retry-${randomUUID().slice(0, 6)}`, topic, async (e, meta) => {
      seen.push({ attempt: meta.attempt, at: Date.now() });
      if (failures > 0) { failures -= 1; throw new Error('db timeout'); }
    });
    await producer.send([{ topic, key: 'ord_1', envelope: event('ord_1') }]);
    await waitFor(() => seen.length === 3);
    expect(seen.map((s) => s.attempt)).toEqual([0, 1, 2]);
    expect(seen[1].at - seen[0].at).toBeGreaterThanOrEqual(150);   // ≥ 0.8 × 200 ms
    expect(c.stats).toMatchObject({ retried: 2, deadLettered: 0, handled: 1 });
    await c.stop();
  });

  it('exhausted retries and poison land in the DLT with reasons; replay after the fix delivers them', async () => {
    const topic = await newTopic();
    const groupId = `g-dlt-${randomUUID().slice(0, 6)}`;
    let fixed = false;
    const handled = [];
    const c = await retrying(groupId, topic, async (e) => {
      if (e.payload.poison) throw new PoisonMessageError('unknown currency XXX');
      if (!fixed) throw new Error('reporting_db read-only');
      handled.push(e.payload.orderId);
    });
    await producer.send([
      { topic, key: 'ord_a', envelope: event('ord_a') },
      { topic, key: 'ord_b', envelope: event('ord_b', { poison: true }) },
    ]);
    await waitFor(() => c.stats.deadLettered === 2);
    const dead = await peekKafkaDeadLetters(kafka, admin, { groupId, tiersMs });
    expect(dead.map((d) => [d.key, d.reason]).sort()).toEqual([['ord_a', 'retries-exhausted'], ['ord_b', 'poison']]);
    expect(dead.find((d) => d.key === 'ord_a')).toMatchObject({ attempts: 3, error: 'reporting_db read-only' });
    expect(dead.find((d) => d.key === 'ord_a').from).toMatch(new RegExp(`^${topic.replace(/\./g, '\\.')}\\[\\d\\]@0$`));

    fixed = true;                                                     // "the fix is deployed"
    const r = await replayKafkaDeadLetters(kafka, admin, { groupId, tiersMs, filter: (s) => s.reason === 'retries-exhausted' });
    expect(r).toEqual({ replayed: 1, passedOver: 1 });
    await waitFor(() => handled.includes('ord_a'));
    // A second replay finds nothing new: the replay group's offset is past both records.
    expect(await replayKafkaDeadLetters(kafka, admin, { groupId, tiersMs })).toEqual({ replayed: 0, passedOver: 0 });
    await c.stop();
  });

  it('backpressure gate: while downstream is unhealthy nothing is processed or committed; afterwards nothing is lost', async () => {
    const topic = await newTopic();
    const groupId = `g-gate-${randomUUID().slice(0, 6)}`;
    let healthy = false;
    const seen = new Set();
    const c = createEventConsumer({
      kafka, groupId, topics: [topic], logger: silent, concurrency: 3, gateCheckMs: 200,
      gate: async () => healthy,
      handle: async (e) => { seen.add(e.payload.orderId); },
    });
    await c.start();
    await producer.send(Array.from({ length: 30 }, (_, i) => ({ topic, key: `ord_${i}`, envelope: event(`ord_${i}`) })));
    await sleep(3_000);
    expect(seen.size).toBe(0);
    expect(c.stats.paused).toBe(true);
    expect((await consumerLag(admin, { groupId, topics: [topic] })).total).toBe(30);
    healthy = true;                                                   // DB is back
    await waitFor(async () => (await consumerLag(admin, { groupId, topics: [topic] })).total === 0);
    expect(seen.size).toBe(30);
    expect(c.stats.paused).toBe(false);
    await c.stop();
  });

  // Part 38.17: the age is what a scrape sees NOW — growing while a handler is stuck, 0 once the partition is idle
  it('record age grows while a handler is stuck and drops to 0 when the consumer is idle at the end', async () => {
    const topic = await newTopic();
    const groupId = `g-age-${randomUUID().slice(0, 6)}`;
    let release;
    const stuck = new Promise((r) => { release = r; });
    let handled = 0;
    const c = createEventConsumer({ kafka, groupId, topics: [topic], logger: silent, fromBeginning: true,
      handle: async () => { await stuck; handled += 1; } });
    await c.start();
    await producer.send([{ topic, key: 'ord_1', envelope: event('ord_1') }]);
    const ageOf = async () => (await recordAgeSnapshot()).filter((v) => v.group === groupId).reduce((m, v) => Math.max(m, v.seconds), 0);
    await waitFor(async () => (await ageOf()) > 0);
    const first = await ageOf();
    await sleep(2_000);
    expect(await ageOf()).toBeGreaterThan(first + 1.5);      // stuck: the age keeps growing
    release();
    await waitFor(() => handled === 1);
    await sleep(11_000);                                      // IDLE_MS = 10 s with nothing to do
    expect(await ageOf()).toBe(0);
    await c.stop();
  }, 60_000);
});
