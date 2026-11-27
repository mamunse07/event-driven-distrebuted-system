// order-service-side publisher → shopflow.notifications (topic) → notification-service consumers.
// Broker: in-process emulator. Real-broker run: see packages/messaging/test/rabbitmq.real.test.js.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as fake from '@onify/fake-amqplib';
import { createRabbitConnection, createPublisher, createCommand } from '@shopflow/messaging';
import { makeSendNotification } from '../../src/application/send-notification.js';
import { createInMemoryDeliveryLog } from '../../src/adapters/persistence/in-memory-delivery-log.js';
import { createNotificationConsumers } from '../../src/adapters/messaging/notification-consumers.js';

const silent = { info() {}, warn() {}, error() {} };
const URL_ = 'amqp://localhost/shopflow';
async function waitFor(predicate, timeoutMs = 2_000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

let notificationRabbit; let orderRabbit; let consumers; let publisher; let sent; let inspect;

beforeEach(async () => {
  fake.resetMock();
  sent = [];
  const provider = { send: async (m) => { sent.push(m); } };
  const sendNotification = makeSendNotification({
    providers: { email: provider, sms: provider }, deliveryLog: createInMemoryDeliveryLog(), clock: { now: () => new Date() }, logger: silent,
  });
  // Two connections = two processes (notification worker, order worker)
  notificationRabbit = createRabbitConnection({ url: URL_, connect: fake.connect, name: 'notification', logger: silent });
  consumers = createNotificationConsumers({ rabbit: notificationRabbit, sendNotification, logger: silent });
  await notificationRabbit.start();

  orderRabbit = createRabbitConnection({ url: URL_, connect: fake.connect, name: 'order', logger: silent });
  publisher = createPublisher({ rabbit: orderRabbit, logger: silent });
  await orderRabbit.start();
  inspect = await (await fake.connect(URL_)).createChannel();
});
afterEach(async () => {
  for (const c of consumers) await c.stop();
  await notificationRabbit.stop();
  await orderRabbit.stop();
});

const notify = (payload, id = randomUUID()) => publisher.publish({
  exchange: 'shopflow.notifications',
  routingKey: `notification.${payload.channel}.${payload.template}`,
  envelope: createCommand({ id, type: 'NotificationRequested', sentAt: new Date().toISOString(), sender: 'order-service', correlationId: 'corr-ord_9', payload }),
});
const base = { template: 'order-confirmed', data: { orderId: 'ord_9', total: { amount: 99900, currency: 'EUR' } } };

describe('NotificationRequested end to end', () => {
  it('routes email and sms by topic routing key; duplicate notificationId sent once', async () => {
    await notify({ ...base, notificationId: 'n-email', channel: 'email', recipient: { email: 'karim@example.com' } });
    await notify({ ...base, notificationId: 'n-sms', channel: 'sms', recipient: { phone: '+8801811000000' } });
    await notify({ ...base, notificationId: 'n-email', channel: 'email', recipient: { email: 'karim@example.com' } }); // saga re-send
    await waitFor(async () => (await inspect.checkQueue('notification-service.email')).messageCount === 0
      && consumers.every((c) => c.inFlight === 0) && sent.length >= 2);
    await sleep(20);
    expect(sent.map((m) => m.idempotencyKey).sort()).toEqual(['n-email', 'n-sms']);
  });

  it('a malformed request lands in the email DLQ and does not block the next one', async () => {
    await notify({ ...base, notificationId: 'bad', channel: 'email', template: 'black-friday', recipient: { email: 'a@example.com' } });
    await notify({ ...base, notificationId: 'good', channel: 'email', recipient: { email: 'a@example.com' } });
    await waitFor(async () => (await inspect.checkQueue('notification-service.email.dlq')).messageCount === 1 && sent.length === 1);
    expect(sent[0].idempotencyKey).toBe('good');
  });
});
