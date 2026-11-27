import { z } from 'zod';
import {
  QUEUES, assertWorkQueue, assertRetryQueues, createConsumer, createRetryPolicy, PoisonMessageError,
} from '@shopflow/messaging';
import { TEMPLATE_IDS, UnknownTemplateError } from '../../application/templates.js';

const Payload = z.discriminatedUnion('channel', [
  z.object({
    notificationId: z.string().min(1).max(100), channel: z.literal('email'), template: z.enum(TEMPLATE_IDS),
    recipient: z.object({ email: z.email() }), data: z.record(z.string(), z.unknown()),
  }),
  z.object({
    notificationId: z.string().min(1).max(100), channel: z.literal('sms'), template: z.enum(TEMPLATE_IDS),
    recipient: z.object({ phone: z.string().regex(/^\+[1-9]\d{7,14}$/) }), data: z.record(z.string(), z.unknown()),
  }),
]);

/** Provider outages last minutes; a confirmation email 12 minutes late is still useful. */
export const NOTIFICATION_RETRY = createRetryPolicy({ delaysMs: [5_000, 30_000, 120_000, 600_000] }); // ≈ 12.6 min

export function toHandler(expectedChannel, sendNotification) {
  return async (envelope) => {
    if (envelope.messageType !== 'NotificationRequested') {
      throw new PoisonMessageError(`unexpected message type ${envelope.messageType}`);
    }
    const parsed = Payload.safeParse(envelope.payload);
    if (!parsed.success) throw new PoisonMessageError(`invalid NotificationRequested: ${parsed.error.issues[0].message}`);
    if (parsed.data.channel !== expectedChannel) {
      throw new PoisonMessageError(`channel ${parsed.data.channel} on the ${expectedChannel} queue (wrong routing key)`);
    }
    try {
      return await sendNotification({ ...envelope, payload: parsed.data });
    } catch (err) {
      if (err instanceof UnknownTemplateError) throw new PoisonMessageError(err.message, { cause: err });
      throw err; // provider timeout / 5xx → transient
    }
  };
}

/**
 * Two queues, two consumers: an SMS gateway outage must not block emails.
 * prefetch is higher than inventory's: the work is I/O-bound waiting on a provider, not DB locks.
 */
export function createNotificationConsumers({ rabbit, sendNotification, logger, prefetch = 20, retry = NOTIFICATION_RETRY }) {
  return [
    ['email', QUEUES.notificationEmail],
    ['sms', QUEUES.notificationSms],
  ].map(([channel, queue]) => createConsumer({
    rabbit, queue: queue.name, prefetch, logger, retry,
    setup: async (ch) => { await assertWorkQueue(ch, queue); await assertRetryQueues(ch, queue, retry); },
    handle: toHandler(channel, sendNotification),
  }));
}
