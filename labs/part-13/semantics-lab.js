#!/usr/bin/env node
/**
 * Part 13 lab — the SAME scenario through ShopFlow's RabbitMQ and Kafka wrappers.
 *
 * 10 events: keys ord_A and ord_B, sequence 1..5 each, interleaved. The handler fails ONCE,
 * transiently, on ord_A #2. Then a NEW subscriber is attached after everything was published.
 *
 *   KAFKA_BROKERS=localhost:9092 node labs/part-13/semantics-lab.js
 *
 * RabbitMQ runs on the in-process emulator (@onify/fake-amqplib) unless AMQP_URL is set.
 * The emulator expires TTL'd messages lazily, so the lab "pokes" the wait queue (Part 10).
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createRabbitConnection, createPublisher, createConsumer, createRetryPolicy, assertWorkQueue, assertRetryQueues,
  QUEUES, createCommand, createKafka, createEventProducer, createEventConsumer, createRetryingConsumer,
  ensureRetryTopics, createEvent,
} from '@shopflow/messaging';

const brokers = process.env.KAFKA_BROKERS?.split(',');
if (!brokers) { console.error('KAFKA_BROKERS is required'); process.exit(1); }
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const SEQ = [];
for (let n = 1; n <= 5; n += 1) for (const key of ['ord_A', 'ord_B']) SEQ.push({ key, n });

const failOnce = () => {
  let failed = false;
  return (key, n) => { if (key === 'ord_A' && n === 2 && !failed) { failed = true; throw new Error('transient'); } };
};
const orderOf = (seen, key) => seen.filter((s) => s.key === key).map((s) => s.n).join(',');
const waitFor = async (pred, poke = async () => {}, ms = 20_000) => {
  const t = Date.now();
  while (!(await pred())) { if (Date.now() - t > ms) throw new Error('timeout'); await poke(); await sleep(20); }
};
const rows = [];

// ---------------- RabbitMQ ----------------
{
  const amqp = process.env.AMQP_URL ? await import('amqplib') : await import('@onify/fake-amqplib');
  if (!process.env.AMQP_URL) amqp.resetMock();
  const url = process.env.AMQP_URL ?? 'amqp://localhost/lab13';
  const rabbit = createRabbitConnection({ url, connect: amqp.connect, name: 'lab13', logger: quiet });
  const q = { ...QUEUES.inventoryRelease, name: `lab13.release.${Date.now()}`, routingKeys: [`lab13.${Date.now()}`] };
  q.deadLetterQueue = `${q.name}.dlq`;
  const policy = createRetryPolicy({ delaysMs: [100], jitter: 0 });
  const seen = [];
  const fail = failOnce();
  createConsumer({
    rabbit, queue: q.name, prefetch: 1, logger: quiet, retry: policy,
    setup: async (ch) => { await assertWorkQueue(ch, q); await assertRetryQueues(ch, q, policy); },
    handle: async (env) => { fail(env.payload.key, env.payload.n); seen.push(env.payload); },
  });
  const publisher = createPublisher({ rabbit, logger: quiet });
  await rabbit.start();
  const admin = await (await amqp.connect(url)).createChannel();
  for (const { key, n } of SEQ) {
    await publisher.publish({
      exchange: q.exchange, routingKey: q.routingKeys[0],
      envelope: createCommand({ id: randomUUID(), sentAt: new Date().toISOString(), type: 'ReleaseInventory', correlationId: key, payload: { key, n } }),
    });
  }
  await waitFor(() => seen.length === 10, () => admin.checkQueue(`${q.name}.retry.1`));
  // A new queue bound AFTER publishing = a new subscriber
  const late = `${q.name}.late`;
  await admin.assertQueue(late, { durable: false });
  await admin.bindQueue(late, q.exchange, q.routingKeys[0]);
  await sleep(200);
  rows.push({ system: 'RabbitMQ queue + delayed retry', 'ord_A order': orderOf(seen, 'ord_A'), 'ord_B order': orderOf(seen, 'ord_B'), 'late subscriber gets': (await admin.checkQueue(late)).messageCount });
  await rabbit.stop();
}

// ---------------- Kafka ----------------
const kafka = createKafka({ brokers, clientId: 'lab13', logger: quiet });
const admin = kafka.admin();
await admin.connect();
const producer = createEventProducer({ kafka, logger: quiet });
await producer.start();
const topic = `lab.semantics-${Date.now()}.v1`;
await admin.createTopics({ topics: [{ topic, numPartitions: 3, replicationFactor: Math.min(3, brokers.length) }] });
await producer.send(SEQ.map(({ key, n }) => ({
  topic, key,
  envelope: createEvent({ id: randomUUID(), type: 'OrderCreated', occurredAt: new Date().toISOString(), producer: 'order-service', correlationId: key, aggregateType: 'Order', aggregateId: key, payload: { orderId: key, key, n } }),
})));

async function kafkaRun(label, make) {
  const seen = [];
  const fail = failOnce();
  const handle = async (env) => { fail(env.payload.key, env.payload.n); seen.push(env.payload); };
  const c = await make(handle);
  await c.start();
  await waitFor(() => seen.length === 10);
  await c.stop();
  return { system: label, 'ord_A order': orderOf(seen, 'ord_A'), 'ord_B order': orderOf(seen, 'ord_B') };
}

const blocking = await kafkaRun('Kafka, blocking retry', async (handle) =>
  createEventConsumer({ kafka, groupId: `lab13-blocking-${Date.now()}`, topics: [topic], handle, logger: quiet, baseDelayMs: 50 }));
const groupId = `lab13-retrying-${Date.now()}`;
await ensureRetryTopics(admin, { groupId, tiersMs: [100], replicationFactor: Math.min(3, brokers.length) });
const nonBlocking = await kafkaRun('Kafka, retry topic', async (handle) =>
  createRetryingConsumer({ kafka, groupId, topics: [topic], handle, tiersMs: [100], inPlaceTries: 1, logger: quiet }));
// A brand-new group, created after everything was published:
let lateCount = 0;
const late = createEventConsumer({ kafka, groupId: `lab13-late-${Date.now()}`, topics: [topic], logger: quiet, handle: async () => { lateCount += 1; } });
await late.start();
await waitFor(() => lateCount === 10);
await late.stop();
rows.push({ ...blocking, 'late subscriber gets': lateCount });
rows.push({ ...nonBlocking, 'late subscriber gets': lateCount });

console.table(rows);
await producer.stop();
await admin.deleteTopics({ topics: [topic] }).catch(() => {});
await admin.disconnect();
