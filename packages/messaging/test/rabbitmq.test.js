// RabbitMQ wrappers tested against @onify/fake-amqplib (an in-process AMQP 0-9-1 emulator).
// What the fake does NOT prove: quorum replication, real TTL timers / x-death headers,
// connection.blocked flow control, network partitions. Those are covered by
// test/rabbitmq.real.test.js, which only runs when AMQP_URL points at a real broker.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import YAML from 'yaml';
import * as fake from '@onify/fake-amqplib';
import {
  EXCHANGES, QUEUES, assertExchanges, assertWorkQueue,
  createRabbitConnection, createPublisher, createConsumer,
  PoisonMessageError, UnroutableMessageError, BrokerUnavailableError,
  createCommand,
} from '../src/index.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const AMQP_URL = 'amqp://localhost/shopflow';

const command = (payload = { orderId: 'ord_1' }) => createCommand({
  id: randomUUID(), sentAt: new Date().toISOString(), type: 'ReserveInventory', sender: 'order-service', correlationId: 'corr-1', payload,
});

async function waitFor(predicate, timeoutMs = 2_000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

let rabbit;
let admin; // separate channel used by the test to inspect queues

beforeEach(async () => {
  fake.resetMock();
  rabbit = createRabbitConnection({ url: AMQP_URL, connect: fake.connect, name: 'test', logger: silent, baseDelayMs: 5 });
  const adminConn = await fake.connect(AMQP_URL);
  admin = await adminConn.createChannel();
});
afterEach(async () => {
  await rabbit.stop();
});

const depth = async (queue) => (await admin.checkQueue(queue)).messageCount;

describe('topology', () => {
  it('matches the commands section of the architecture catalog', async () => {
    const catalog = YAML.parse(await readFile(new URL('../../../docs/architecture/catalog.yaml', import.meta.url), 'utf8'));
    for (const [name, c] of Object.entries(catalog.commands)) {
      for (const queueName of c.queues) {
        const q = Object.values(QUEUES).find((x) => x.name === queueName);
        expect(q, `${name}: queue ${queueName} missing in QUEUES`).toBeDefined();
        expect(q.exchange).toBe(c.exchange);
        expect(c.routingKeys).toEqual(expect.arrayContaining(q.routingKeys));
        expect(queueName.startsWith(`${c.receiver}.`), 'R6: receiver owns the queue').toBe(true);
      }
    }
  });

  it('asserting twice is idempotent and binds queue + DLQ', async () => {
    await assertExchanges(admin);
    await assertWorkQueue(admin, QUEUES.inventoryReserve);
    await assertWorkQueue(admin, QUEUES.inventoryReserve);
    admin.publish(EXCHANGES.commands.name, 'inventory.reserve', Buffer.from('{}'));
    await waitFor(async () => (await depth('inventory-service.reserve')) === 1);
    expect(await depth('inventory-service.reserve.dlq')).toBe(0);
  });

  it('topic exchange: notification.email.* reaches the email queue only', async () => {
    await assertWorkQueue(admin, QUEUES.notificationEmail);
    await assertWorkQueue(admin, QUEUES.notificationSms);
    admin.publish(EXCHANGES.notifications.name, 'notification.email.order-confirmed', Buffer.from('{}'));
    admin.publish(EXCHANGES.notifications.name, 'notification.sms.order-confirmed', Buffer.from('{}'));
    admin.publish(EXCHANGES.notifications.name, 'notification.push.order-confirmed', Buffer.from('{}')); // nobody bound
    await waitFor(async () => (await depth('notification-service.email')) === 1 && (await depth('notification-service.sms')) === 1);
  });
});

describe('publisher (confirm channel)', () => {
  it('resolves after the broker confirms; message carries AMQP properties', async () => {
    const publisher = createPublisher({ rabbit, logger: silent });
    await rabbit.start();
    await assertWorkQueue(admin, QUEUES.inventoryReserve);

    const cmd = command();
    await publisher.publish({ exchange: 'shopflow.commands', routingKey: 'inventory.reserve', envelope: cmd });

    const msg = await admin.get('inventory-service.reserve');
    expect(msg.properties).toMatchObject({
      messageId: cmd.messageId, type: 'ReserveInventory', correlationId: 'corr-1',
      contentType: 'application/json',
    });
    // real amqplib encodes persistent:true as deliveryMode=2; the emulator keeps the option name
    expect(msg.properties.deliveryMode === 2 || msg.properties.persistent === true).toBe(true);
    expect(JSON.parse(msg.content.toString())).toEqual(cmd);
  });

  it('rejects unroutable messages (mandatory=true) instead of silently dropping them', async () => {
    const publisher = createPublisher({ rabbit, logger: silent });
    await rabbit.start();
    await assertExchanges(admin);
    await expect(publisher.publish({ exchange: 'shopflow.commands', routingKey: 'inventory.typo', envelope: command() }))
      .rejects.toBeInstanceOf(UnroutableMessageError);
  });

  it('fails fast with BrokerUnavailableError before the connection exists', async () => {
    const publisher = createPublisher({ rabbit, logger: silent });
    await expect(publisher.publish({ exchange: 'x', routingKey: 'y', envelope: command() }))
      .rejects.toBeInstanceOf(BrokerUnavailableError);
  });
});

describe('consumer (manual ack, prefetch)', () => {
  const start = async (handle, opts = {}) => {
    const consumer = createConsumer({
      rabbit, queue: QUEUES.inventoryReserve.name, logger: silent, handle,
      setup: (ch) => assertWorkQueue(ch, QUEUES.inventoryReserve), ...opts,
    });
    await rabbit.start();
    return consumer;
  };
  const send = (body) => admin.publish('shopflow.commands', 'inventory.reserve',
    Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)), { persistent: true });

  it('acks after the handler succeeds', async () => {
    const seen = [];
    const consumer = await start(async (env) => { seen.push(env.messageType); });
    send(command());
    await waitFor(() => seen.length === 1 && consumer.inFlight === 0);
    expect(await depth('inventory-service.reserve')).toBe(0);
    expect(await depth('inventory-service.reserve.dlq')).toBe(0);
  });

  it('requeues on a transient error; the redelivery is flagged', async () => {
    const deliveries = [];
    await start(async (env, meta) => {
      deliveries.push(meta.redelivered);
      if (deliveries.length === 1) throw new Error('connection to postgres reset');
    });
    send(command());
    await waitFor(() => deliveries.length === 2);
    expect(deliveries).toEqual([false, true]);
  });

  it('dead-letters PoisonMessageError, invalid JSON and invalid envelopes', async () => {
    let calls = 0;
    await start(async () => { calls += 1; throw new PoisonMessageError('unknown sku'); });
    send(command());
    send('{not json');
    send({ hello: 'world' });
    await waitFor(async () => (await depth('inventory-service.reserve.dlq')) === 3);
    expect(calls).toBe(1); // the two malformed messages never reached the handler
    expect(await depth('inventory-service.reserve')).toBe(0);
  });

  it('never has more than `prefetch` unacked messages in flight', async () => {
    let active = 0;
    let max = 0;
    let done = 0;
    await start(async () => {
      active += 1; max = Math.max(max, active);
      await sleep(10);
      active -= 1; done += 1;
    }, { prefetch: 3 });
    for (let i = 0; i < 12; i += 1) send(command({ orderId: `ord_${i}` }));
    await waitFor(() => done === 12);
    expect(max).toBe(3);
  });

  it('stop() waits for in-flight handlers before closing the channel', async () => {
    let finished = false;
    const consumer = await start(async () => { await sleep(50); finished = true; });
    send(command());
    await waitFor(() => consumer.inFlight === 1);
    await consumer.stop();
    expect(finished).toBe(true);
    expect(await depth('inventory-service.reserve')).toBe(0); // acked, not lost or requeued
  });

  it('re-creates channel and consumer after the connection drops', async () => {
    const seen = [];
    await start(async (env) => { seen.push(env.payload.orderId); });
    send(command({ orderId: 'before' }));
    await waitFor(() => seen.length === 1);

    await rabbit.dropConnectionForTesting();
    await waitFor(() => rabbit.isConnected);

    send(command({ orderId: 'after' }));
    await waitFor(() => seen.length === 2);
    expect(seen).toEqual(['before', 'after']);
  });
});
