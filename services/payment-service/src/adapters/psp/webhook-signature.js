import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * PayFast-style webhook signatures (the same scheme Stripe uses):
 *   header  PayFast-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>
 *
 * - The RAW body is signed: verify before JSON.parse, never re-serialise.
 * - The timestamp is inside the signature: an attacker cannot replay an old event with a new time,
 *   and events older than `toleranceS` are rejected (replay window).
 * - Constant-time comparison: no timing oracle on the signature.
 */
export class WebhookSignatureError extends Error {
  constructor(message) { super(message); this.name = 'WebhookSignatureError'; }
}

export function signWebhook(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

export function verifyWebhook(rawBody, header, secret, { toleranceS = 300, now = Date.now() } = {}) {
  const parts = Object.fromEntries(String(header ?? '').split(',').map((kv) => kv.split('=')));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) throw new WebhookSignatureError('malformed signature header');
  if (Math.abs(now / 1000 - t) > toleranceS) throw new WebhookSignatureError('timestamp outside tolerance');
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex'), 'hex');
  const given = Buffer.from(parts.v1, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new WebhookSignatureError('signature mismatch');
}
