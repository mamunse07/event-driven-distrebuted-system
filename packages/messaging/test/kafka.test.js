// Kafka tests. The catalog-sync test always runs; the rest need a Kafka-protocol cluster:
//   KAFKA_BROKERS=localhost:9092 npm test -w @shopflow/messaging
// In the book's build environment they ran against kfake (franz-go's in-process Kafka
// implementation, 3 brokers — tools/kafka-test-cluster). On your machine: the compose Kafka.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import YAML from 'yaml';
import {
  TOPICS, createKafka, createEventProducer, createEventConsumer, consumerLag, createEvent, PoisonMessageError,
} from '../src/index.js';

const BROKERS = process.env.KAFKA_BROKERS?.split(',');
const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe('topics', () => {
  it('match the topics section of the architecture catalog', async () => {
    const catalog = YAML.parse(await readFile(new URL('../../../docs/architecture/catalog.yaml', import.meta.url), 'utf8'));
    expect(Object.keys(TOPICS).sort()).toEqual(Object.keys(catalog.topics).sort());
    for (const [name, t] of Object.entries(catalog.topics)) {
      expect(TOPICS[name], name).toMatchObject({
        partitions: t.partitions, replicationFactor: t.replicationFactor,
        minInsyncReplicas: t.minInsyncReplicas, retentionDays: t.retentionDays,
      });
    }
  });
});

/** Java client's default partitioner (murmur2, positive, mod n) — the reference implementation. */
function javaPartition(key, partitions) {
  const buf = Buffer.from(key);
  const m = 0x5bd1e995;
  let len = buf.length;
  let h = (0x9747b28c ^ len) | 0;
  let i = 0;
  while (len >= 4) {
    let k = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
    k = Math.imul(k, m); k ^= k >>> 24; k = Math.imul(k, m);
    h = Math.imul(h, m); h ^= k;
    i += 4; len -= 4;
  }
  switch (len) { // eslint-disable-line default-case
    case 3: h ^= buf[i + 2] << 16; // falls through
    case 2: h ^= buf[i + 1] << 8;  // falls through
    case 1: h ^= buf[i]; h = Math.imul(h, m);
  }
  h ^= h >>> 13; h = Math.imul(h, m); h ^= h >>> 15;
  return (h & 0x7fffffff) % partitions;
}

describe.skipIf(!BROKERS)('Kafka (needs KAFKA_BROKERS)', { timeout: 60_000 }, () => {
  const kafka = createKafka({ brokers: BROKERS, clientId: 'messaging-test', logger: silent });
  let admin;
  let producer;
  const run = randomUUID().slice(0, 8);
  const newTopic = async (partitions = 6) => {
    const topic = `test.t${run}-${Math.random().toString(36).slice(2, 7)}.v1`;
    await admin.createTopics({ topics: [{ topic, numPartitions: partitions, replicationFactor: Math.min(3, BROKERS.length > 1 ? 3 : 1) }] });
    return topic;
  };
  const event = (orderId, seq, extra = {}) => createEvent({
    id: randomUUID(), type: 'OrderCreated', occurredAt: new Date().toISOString(), producer: 'order-service', correlationId: `corr-${orderId}`,
    aggregateType: 'Order', aggregateId: orderId, payload: { orderId, seq, ...extra },
  });
  const waitFor = async (predicate, timeoutMs = 20_000) => {
    const start = Date.now();
    while (!(await predicate())) {
      if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
      await sleep(50);
    }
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

  it('same key → same partition, and the SAME partition the Java client would choose', async () => {
    const topic = await newTopic(12);
    const keys = ['ord_1', 'ord_2', 'ord_42', 'ord_0192f1c4', 'MUG-BLUE'];
    const results = await producer.send(keys.map((k) => ({ topic, key: k, envelope: event(k, 1) })));
    const offsets = await admin.fetchTopicOffsets(topic);
    const used = offsets.filter((o) => o.high !== '0').map((o) => o.partition).sort((a, b) => a - b);
    const expected = [...new Set(keys.map((k) => javaPartition(k, 12)))].sort((a, b) => a - b);
    expect(used).toEqual(expected);
    expect(results.every((r) => r.errorCode === 0)).toBe(true);
  });

  it('per-key order is preserved; commit after processing; a restarted member continues where the group stopped', async () => {
    const topic = await newTopic(6);
    const groupId = `g-order-${run}`;
    const seen = [];
    const c1 = createEventConsumer({ kafka, groupId, topics: [topic], logger: silent, handle: async (e) => { seen.push(e.payload); } });
    await c1.start();
    await producer.send([1, 2, 3, 4, 5].flatMap((seq) => ['ord_a', 'ord_b'].map((k) => ({ topic, key: k, envelope: event(k, seq) }))));
    await waitFor(() => seen.length === 10);
    for (const k of ['ord_a', 'ord_b']) expect(seen.filter((p) => p.orderId === k).map((p) => p.seq)).toEqual([1, 2, 3, 4, 5]);
    await c1.stop();

    await producer.send([{ topic, key: 'ord_a', envelope: event('ord_a', 6) }]);
    const seenAfter = [];
    const c2 = createEventConsumer({ kafka, groupId, topics: [topic], logger: silent, handle: async (e) => { seenAfter.push(e.payload.seq); } });
    await c2.start();
    await waitFor(() => seenAfter.length >= 1);
    await sleep(500);
    expect(seenAfter).toEqual([6]);           // nothing already committed is redelivered
    await c2.stop();
  });

  it('a transient failure is retried in place (order kept); poison goes to the onPoison handler', async () => {
    const topic = await newTopic(1);
    const seqs = [];
    let failures = 2;
    const parked = [];
    const c = createEventConsumer({
      kafka, groupId: `g-retry-${run}`, topics: [topic], logger: silent, baseDelayMs: 10,
      onPoison: async (err, meta) => { parked.push(meta.offset); },   // e.g. write to a DLT (createRetryingConsumer does)
      handle: async (e) => {
        if (e.payload.poison) throw new PoisonMessageError('bad');
        if (e.payload.seq === 2 && failures > 0) { failures -= 1; throw new Error('db down'); }
        seqs.push(e.payload.seq);
      },
    });
    await c.start();
    await producer.send([
      { topic, key: 'k', envelope: event('k', 1) },
      { topic, key: 'k', envelope: event('k', 2) },
      { topic, key: 'k', envelope: event('k', 99, { poison: true }) },
      { topic, key: 'k', envelope: event('k', 3) },
    ]);
    await waitFor(() => seqs.length === 3);
    expect(seqs).toEqual([1, 2, 3]);
    expect(c.stats).toMatchObject({ retries: 2 });
    expect(parked).toEqual(['2']);
    await c.stop();
  });

  it('two members of one group share the partitions; lag drops to zero', async () => {
    const topic = await newTopic(6);
    const groupId = `g-share-${run}`;
    const byMember = { a: new Set(), b: new Set() };
    const member = (name) => createEventConsumer({
      kafka, groupId, topics: [topic], logger: silent,
      handle: async (_e, meta) => { byMember[name].add(meta.partition); },
    });
    const a = member('a');
    const b = member('b');
    await a.start();
    await b.start();
    await sleep(3_000); // let the group settle on two members
    await producer.send(Array.from({ length: 60 }, (_, i) => ({ topic, key: `ord_${i}`, envelope: event(`ord_${i}`, 1) })));
    await waitFor(async () => (await consumerLag(admin, { groupId, topics: [topic] })).total === 0);
    expect(byMember.a.size).toBeGreaterThan(0);
    expect(byMember.b.size).toBeGreaterThan(0);
    expect([...byMember.a].some((p) => byMember.b.has(p))).toBe(false); // a partition has ONE owner
    await a.stop();
    await b.stop();
  });
});
