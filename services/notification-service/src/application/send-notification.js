import { renderTemplate } from './templates.js';

/**
 * Use case: deliver one NotificationRequested.
 *
 * Ports:
 *   providers.email.send({ idempotencyKey, to, subject, text })
 *   providers.sms.send({ idempotencyKey, to, text })
 *   deliveryLog.find(notificationId) / deliveryLog.markSent(notificationId, meta)
 *
 * Idempotency — an external side effect cannot join our DB transaction, so:
 *   1. already SENT for this notificationId → skip (redelivery, duplicate publish)
 *   2. send with idempotencyKey = notificationId → the provider de-duplicates
 *      the crash window "sent but not yet recorded" (if it supports keys)
 *   3. record SENT
 * Without step 2 the guarantee is at-least-once: a crash between 2 and 3 sends twice.
 * For an order email that is acceptable; for a payment it would not be (Part 15).
 */
export function makeSendNotification({ providers, deliveryLog, clock, logger }) {
  return async function sendNotification(command) {
    const { notificationId, channel, template, recipient, data } = command.payload;

    const previous = await deliveryLog.find(notificationId);
    if (previous?.status === 'SENT') {
      logger.info({ notificationId }, 'notification already sent — skipping');
      return { duplicate: true };
    }

    const content = renderTemplate(template, data); // UnknownTemplateError → poison
    if (channel === 'email') {
      await providers.email.send({ idempotencyKey: notificationId, to: recipient.email, subject: content.subject, text: content.text });
    } else {
      await providers.sms.send({ idempotencyKey: notificationId, to: recipient.phone, text: content.sms });
    }

    await deliveryLog.markSent(notificationId, {
      channel, template, sentAt: clock.now().toISOString(), correlationId: command.correlationId,
    });
    // Part 11+: NotificationSent event via the outbox for the support audit trail.
    return { duplicate: false };
  };
}
