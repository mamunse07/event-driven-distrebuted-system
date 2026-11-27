import { describe, it, expect } from 'vitest';
import { PoisonMessageError } from '@shopflow/messaging';
import { makeSendNotification } from '../../src/application/send-notification.js';
import { createInMemoryDeliveryLog } from '../../src/adapters/persistence/in-memory-delivery-log.js';
import { toHandler } from '../../src/adapters/messaging/notification-consumers.js';

const silent = { info() {}, warn() {}, error() {} };
const recorder = () => { const sent = []; return { sent, async send(m) { sent.push(m); } }; };
const setup = () => {
  const email = recorder();
  const sms = recorder();
  const deliveryLog = createInMemoryDeliveryLog();
  const send = makeSendNotification({ providers: { email, sms }, deliveryLog, clock: { now: () => new Date('2026-10-07T10:00:00Z') }, logger: silent });
  return { email, sms, deliveryLog, send };
};
const cmd = (payload) => ({ messageId: 'm1', messageType: 'NotificationRequested', correlationId: 'c', payload });
const confirmed = {
  notificationId: 'ntf_ord_1_confirmed', channel: 'email', template: 'order-confirmed',
  recipient: { email: 'rahim@example.com' }, data: { orderId: 'ord_1', total: { amount: 125000, currency: 'EUR' } },
};

describe('sendNotification', () => {
  it('renders and sends once, keyed by notificationId', async () => {
    const { email, deliveryLog, send } = setup();
    await send(cmd(confirmed));
    expect(email.sent).toEqual([{ idempotencyKey: 'ntf_ord_1_confirmed', to: 'rahim@example.com', subject: 'Order ord_1 confirmed', text: expect.stringContaining('1250.00 EUR') }]);
    expect(await deliveryLog.find('ntf_ord_1_confirmed')).toMatchObject({ status: 'SENT', channel: 'email' });
  });

  it('a second message with the same notificationId (new messageId) is skipped', async () => {
    const { email, send } = setup();
    await send(cmd(confirmed));
    expect(await send({ ...cmd(confirmed), messageId: 'm2' })).toEqual({ duplicate: true });
    expect(email.sent).toHaveLength(1);
  });

  it('provider failure leaves no SENT record, so a retry sends again', async () => {
    const { deliveryLog, send } = setup();
    const failing = makeSendNotification({
      providers: { email: { send: async () => { throw new Error('provider 503'); } } },
      deliveryLog, clock: { now: () => new Date() }, logger: silent,
    });
    await expect(failing(cmd(confirmed))).rejects.toThrow('provider 503');
    expect(await deliveryLog.find(confirmed.notificationId)).toBeNull();
    await send(cmd(confirmed));
    expect(deliveryLog.size).toBe(1);
  });
});

describe('notification consumer handler', () => {
  it('sms on the sms queue goes to the sms provider', async () => {
    const { sms, send } = setup();
    const payload = { ...confirmed, notificationId: 'n2', channel: 'sms', recipient: { phone: '+8801711000000' } };
    await toHandler('sms', send)(cmd(payload));
    expect(sms.sent[0]).toMatchObject({ to: '+8801711000000', text: expect.stringContaining('ord_1') });
  });

  it.each([
    ['unknown template', { ...confirmed, template: 'black-friday' }],
    ['missing template data', { ...confirmed, data: { orderId: 'ord_1' } }],
    ['bad email', { ...confirmed, recipient: { email: 'not-an-email' } }],
    ['sms payload on the email queue', { ...confirmed, channel: 'sms', recipient: { phone: '+8801711000000' } }],
  ])('%s → poison', async (_, payload) => {
    const { send } = setup();
    await expect(toHandler('email', send)(cmd(payload))).rejects.toBeInstanceOf(PoisonMessageError);
  });
});
