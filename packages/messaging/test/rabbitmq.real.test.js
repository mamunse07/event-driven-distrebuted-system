// Runs ONLY against a real RabbitMQ 4.x:
//   docker compose -f infrastructure/docker/compose.yaml up -d rabbitmq
//   AMQP_URL=amqp://shopflow:rabbitmq_dev_pw@localhost:5672/shopflow npm test -w @shopflow/messaging
// Proves what the emulator cannot: the broker ACCEPTS our quorum + at-least-once dead-letter
// arguments, per-message TTL really delays (no lazy expiry), persistent delivery mode on the wire.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import amqplib from 'amqplib';
import {
  QUEUES, assertWorkQueue, assertRetryQueues, createRabbitConnection, createPublisher, createConsumer,
  createRetryPolicy, PoisonMessageError, HEADERS, createCommand,
} from '../src/index.js';

const AMQP_URL = process.env.AMQP_URL;
const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe.skipIf(!AMQP_URL)('real RabbitMQ', () => {
  const name = `test.reserve.${process.pid}`;
  const q = { ...QUEUES.inventoryReserve, name, deadLetterQueue: `${name}.dlq`, routingKeys: [name] };
  const policy = createRetryPolicy({ delaysMs: [400], jitter: 0 });
  let rabbit;
  let admin;
  let adminConn;

  beforeAll(async () => {
    adminConn = await amqplib.connect(AMQP_URL);
    admin = await adminConn.createChannel();
    rabbit = createRabbitConnection({ url: AMQP_URL, connect: amqplib.connect, name: 'real-test', logger: silent });
  });
  afterAll(async () => {
    await rabbit?.stop();
    for (const x of [q.name, q.deadLetterQueue, `${q.name}.retry.1`]) await admin?.deleteQueue(x).catch(() => {});
    await adminConn?.close();
  });

  it('retry waits for the TTL, then poison lands in the DLQ with our reason headers', async () => {
    const publisher = createPublisher({ rabbit, logger: silent });
    const seenAt = [];
    createConsumer({
      rabbit, queue: q.name, logger: silent, retry: policy,
      setup: async (ch) => { await assertWorkQueue(ch, q); await assertRetryQueues(ch, q, policy); },
      handle: async () => {
        seenAt.push(Date.now());
        if (seenAt.length === 1) throw new Error('transient');
        throw new PoisonMessageError('test poison');
      },
    });
    await rabbit.start();

    const cmd = createCommand({ id: randomUUID(), sentAt: new Date().toISOString(), type: 'ReserveInventory', correlationId: 'c', payload: {} });
    await publisher.publish({ exchange: q.exchange, routingKey: q.routingKeys[0], envelope: cmd });

    let dead = false;
    for (let i = 0; i < 100 && !dead; i += 1) { dead = await admin.get(q.deadLetterQueue, { noAck: true }); if (!dead) await sleep(50); }
    expect(seenAt).toHaveLength(2);
    expect(seenAt[1] - seenAt[0]).toBeGreaterThanOrEqual(350);   // the TTL really delayed it
    expect(dead.properties.deliveryMode).toBe(2);
    expect(dead.properties.messageId).toBe(cmd.messageId);
    expect(dead.properties.headers).toMatchObject({ [HEADERS.deadReason]: 'poison', [HEADERS.retryCount]: 1 });
    // The hop through the wait queue was a broker dead-lettering → x-death records it.
    expect(dead.properties.headers['x-death'][0]).toMatchObject({ queue: `${q.name}.retry.1`, reason: 'expired' });
  });
});
