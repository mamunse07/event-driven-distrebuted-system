import { setTimeout as sleep } from 'node:timers/promises';
import { EXCHANGES } from './topology.js';
import { HEADERS, republishOptions } from './consumer.js';
import { trackReturns, publishConfirmed } from './confirm.js';

/**
 * DLQ operations for people (and the tools/dlq.js CLI).
 *
 * Both functions take messages with basic.get WITHOUT auto-ack and HOLD them unacked until
 * the end. That is what stops the loop from seeing the same message twice: a held message
 * is invisible to the next get. At the end, everything we did not replay is nack'ed back.
 */

const summary = (msg) => {
  const h = msg.properties.headers ?? {};
  const death = Array.isArray(h['x-death']) ? h['x-death'][0] : null;
  return {
    messageId: msg.properties.messageId,
    type: msg.properties.type,
    correlationId: msg.properties.correlationId,
    reason: h[HEADERS.deadReason] ?? death?.reason ?? 'unknown', // ours, else the broker's (delivery_limit…)
    error: h[HEADERS.error] ?? null,
    failedAt: h[HEADERS.failedAt] ?? null,
    retries: h[HEADERS.retryCount] ?? 0,
    replays: h[HEADERS.replayCount] ?? 0,
  };
};

/**
 * Part 38.9 — a DLQ of 40 000 messages is not 40 000 problems. Group dead letters by FINGERPRINT: message type +
 * reason + the error with its variable parts (ids, numbers, quoted values) replaced, so "invalid amount for
 * ord_123" and "… ord_456" are one group. Triage is per group: a bug (fix, deploy, then replay the group), a
 * dependency outage (replay once it is back), garbage (park with a note — never replay).
 */
export function errorFingerprint(error) {
  return String(error ?? '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b(ord|pay|usr|prd|evt|res)_[A-Za-z0-9-]+/g, '<$1>')
    .replace(/"[^"]*"|'[^']*'/g, '<str>')
    .replace(/\b\d+(\.\d+)?\b/g, '<n>')
    .slice(0, 160);
}

export function summarizeDeadLetters(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.type ?? '?'}|${r.reason}|${errorFingerprint(r.error)}`;
    const g = groups.get(key) ?? { type: r.type ?? '?', reason: r.reason, fingerprint: errorFingerprint(r.error), count: 0, firstFailedAt: null, lastFailedAt: null, replayed: 0, samples: [] };
    g.count += 1;
    if (r.replays > 0) g.replayed += 1;
    if (r.failedAt && (!g.firstFailedAt || r.failedAt < g.firstFailedAt)) g.firstFailedAt = r.failedAt;
    if (r.failedAt && (!g.lastFailedAt || r.failedAt > g.lastFailedAt)) g.lastFailedAt = r.failedAt;
    if (g.samples.length < 3) g.samples.push(r.messageId);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** Look without changing anything. */
export async function peekDeadLetters(channel, queue, { limit = 20 } = {}) {
  const held = [];
  try {
    for (let i = 0; i < limit; i += 1) {
      const msg = await channel.get(`${queue}.dlq`, { noAck: false });
      if (!msg) break;
      held.push(msg);
    }
    return held.map(summary);
  } finally {
    for (const msg of held) channel.nack(msg, false, true);
  }
}

/**
 * Move dead letters back to the work queue through shopflow.retry (routing key = queue name).
 * Only messages accepted by `filter` are replayed; the retry counter starts again from zero.
 *
 * @param {object} channel  a CONFIRM channel — each message is acked in the DLQ only after
 *                          the broker confirmed the copy in the work queue (crash → duplicate, never loss)
 * @param {{ limit?: number, ratePerSec?: number, filter?: (s: ReturnType<typeof summary>) => boolean }} options
 */
export async function replayDeadLetters(channel, queue, { limit = 100, ratePerSec = 20, filter = () => true } = {}) {
  const returned = trackReturns(channel);
  const skipped = [];
  const replayed = [];
  try {
    while (replayed.length < limit) {
      const msg = await channel.get(`${queue}.dlq`, { noAck: false });
      if (!msg) break;
      const s = summary(msg);
      if (!filter(s)) { skipped.push(msg); continue; }

      const headers = { [HEADERS.retryCount]: 0, [HEADERS.replayCount]: Number(s.replays) + 1 };
      await publishConfirmed(channel, returned, {
        exchange: EXCHANGES.retry.name,
        routingKey: queue,
        content: msg.content,
        options: republishOptions(msg, headers),
      });
      channel.ack(msg);
      replayed.push(s);
      // Rate limit: 5 000 messages at once would hit the downstream like a flash sale.
      if (ratePerSec > 0) await sleep(1000 / ratePerSec);
    }
    return { replayed, skipped: skipped.length };
  } finally {
    for (const msg of skipped) channel.nack(msg, false, true);
  }
}
