/**
 * Development providers: print instead of sending. A real adapter (SES, SendGrid,
 * an SMS gateway) implements the same `send` port — Part 24 adds one with secrets.
 * Never log the full address in production: PII (Part 4 data classification).
 */
const mask = (value = '') => value.replace(/^(.).*(@.*)$/, '$1***$2').replace(/^(\+?\d{3}).*(\d{2})$/, '$1*****$2');

export function createConsoleEmailProvider({ logger }) {
  return {
    async send({ idempotencyKey, to, subject }) {
      logger.info({ idempotencyKey, to: mask(to), subject }, '[dev] email sent');
      return { providerMessageId: `console-${idempotencyKey}` };
    },
  };
}

export function createConsoleSmsProvider({ logger }) {
  return {
    async send({ idempotencyKey, to }) {
      logger.info({ idempotencyKey, to: mask(to) }, '[dev] sms sent');
      return { providerMessageId: `console-${idempotencyKey}` };
    },
  };
}
