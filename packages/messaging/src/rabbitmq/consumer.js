import { setTimeout as sleep } from 'node:timers/promises';
import { assertValidEnvelope } from '../envelope.js';
import { withConsumerSpan } from '@shopflow/observability';
import { EXCHANGES } from './topology.js';
import { trackReturns, publishConfirmed } from './confirm.js';

/** Throw (or wrap) this when retrying can never succeed → message goes to the DLQ. */
export class PoisonMessageError extends Error {
  constructor(message, { cause } = {}) {
    super(message, { cause });
    this.name = 'PoisonMessageError';
  }
}

export function parseEnvelope(msg) {
  let body;
  try {
    body = JSON.parse(msg.content.toString('utf8'));
  } catch {
    throw new PoisonMessageError('message body is not valid JSON');
  }
  try {
    return assertValidEnvelope(body);
  } catch (err) {
    throw new PoisonMessageError(err.message);
  }
}

export const HEADERS = {
  retryCount: 'x-retry-count',
  lastError: 'x-last-error',
  deadReason: 'x-shopflow-dead-reason',   // 'poison' | 'retries-exhausted'
  error: 'x-shopflow-error',
  failedAt: 'x-shopflow-failed-at',
  queue: 'x-shopflow-queue',
  replayCount: 'x-shopflow-replay-count',
};

const short = (text) => String(text ?? '').slice(0, 500); // headers are not a log; never put payload values here

/** Copy the properties a re-published message must keep (identity, tracing, persistence). */
export function republishOptions(msg, headers, extra = {}) {
  const p = msg.properties;
  return {
    persistent: true,
    contentType: p.contentType ?? 'application/json',
    messageId: p.messageId,
    type: p.type,
    correlationId: p.correlationId,
    timestamp: p.timestamp,
    appId: p.appId,
    headers: { ...(p.headers ?? {}), ...headers },
    ...extra,
  };
}

/**
 * Consumer with MANUAL acknowledgements, bounded prefetch and (optionally) DELAYED RETRIES.
 *
 *   handler resolves              → ack
 *   PoisonMessageError            → publish to shopflow.dlx (with reason headers) → ack
 *   transient error, retries left → publish to <queue>.retry.<n> with a per-message TTL → ack
 *                                   (the wait queue dead-letters it back after the delay)
 *   transient error, no retries   → DLQ with reason 'retries-exhausted'
 *   no retry policy configured    → nack(requeue=true) — the Part 9 behaviour
 *
 * "Re-publish, then ack" runs on a CONFIRM channel: the ack is sent only after the broker
 * confirmed the copy. A crash in between leaves both → a duplicate, which the inbox absorbs.
 * If the re-publish fails we fall back to nack(requeue=true): never lose, at worst retry early.
 *
 * Recovery: if the channel dies while the connection lives (channel error, consumer
 * cancelled by the broker), the consumer opens a new channel after `reopenDelayMs`.
 */
export function createConsumer({
  rabbit, queue, prefetch = 10, setup, handle, logger = console,
  retry = null, reopenDelayMs = 1_000, confirmTimeoutMs = 5_000,
}) {
  let channel = null;
  let consumerTag = null;
  let stopping = false;
  let generation = 0;               // ignore close events of channels we already replaced
  let reopenFailures = 0;           // backoff when the channel keeps dying (e.g. 406 on every setup)
  let paused = false;               // Part 26.6: no new deliveries (the dependency is known to be down)
  let currentPrefetch = prefetch;
  let returnedOf = null;
  const inFlight = new Set();

  async function deadLetter(ch, returned, msg, reason, err, retries) {
    await publishConfirmed(ch, returned, {
      exchange: EXCHANGES.deadLetter.name,
      routingKey: queue,
      content: msg.content,
      options: republishOptions(msg, {
        [HEADERS.deadReason]: reason,
        [HEADERS.error]: short(err.message),
        [HEADERS.failedAt]: new Date().toISOString(),
        [HEADERS.queue]: queue,
        [HEADERS.retryCount]: retries,
      }),
      timeoutMs: confirmTimeoutMs,
    });
  }

  async function scheduleRetry(ch, returned, msg, nextRetry, err) {
    const delayMs = retry.delayFor(nextRetry);
    await publishConfirmed(ch, returned, {
      exchange: EXCHANGES.retry.name,
      routingKey: retry.waitQueue(queue, nextRetry),
      content: msg.content,
      options: republishOptions(msg, {
        [HEADERS.retryCount]: nextRetry,
        [HEADERS.lastError]: short(err.message),
      }, { expiration: String(delayMs) }),
      timeoutMs: confirmTimeoutMs,
    });
    return delayMs;
  }

  async function processMessage(ch, returned, msg) {
    const headers = msg.properties.headers ?? {};
    const retries = Number(headers[HEADERS.retryCount] ?? 0);
    const log = { queue, messageId: msg.properties.messageId, retries };
    try {
      const envelope = parseEnvelope(msg);
      // Part 29.6: continue the trace the message carries (captured when it was written to the outbox)
      await withConsumerSpan(envelope, { system: 'rabbitmq', destination: queue },
        () => handle(envelope, { redelivered: msg.fields.redelivered === true, retries, headers }),
        { outcomeOf: (e) => (e instanceof PoisonMessageError ? 'poison' : 'retry') });
      ch.ack(msg);
      return;
    } catch (err) {
      try {
        if (err instanceof PoisonMessageError) {
          logger.error({ ...log, reason: err.message }, 'poison message → DLQ');
          await deadLetter(ch, returned, msg, 'poison', err, retries);
        } else if (retry && retries < retry.maxRetries) {
          const delayMs = await scheduleRetry(ch, returned, msg, retries + 1, err);
          logger.warn({ ...log, err: err.message, delayMs }, 'transient failure → delayed retry');
        } else if (retry) {
          logger.error({ ...log, err: err.message }, 'retries exhausted → DLQ');
          await deadLetter(ch, returned, msg, 'retries-exhausted', err, retries);
        } else {
          logger.warn({ ...log, err: err.message }, 'transient failure → requeue');
          ch.nack(msg, false, true);
          return;
        }
        ch.ack(msg);
      } catch (publishErr) {
        // Could not park the message safely — give it back to the queue instead of losing it.
        logger.error({ ...log, err: publishErr.message }, 're-publish failed → requeue');
        ch.nack(msg, false, true);
      }
    }
  }

  async function open(conn) {
    const myGeneration = ++generation;
    const ch = await conn.createConfirmChannel();
    const returned = trackReturns(ch);
    ch.on('error', (err) => logger.error({ queue, err: err.message }, 'consumer channel error'));
    ch.on('close', () => {
      if (myGeneration !== generation) return;
      channel = null;
      if (stopping || !rabbit.isConnected) return; // a dead connection is the connection's job
      const delay = Math.min(30_000, reopenDelayMs * 2 ** reopenFailures);
      reopenFailures += 1;
      logger.warn({ queue, delayMs: delay }, 'consumer channel closed — reopening');
      sleep(delay).then(() => {
        if (!stopping && myGeneration === generation) {
          open(conn).catch((err) => logger.error({ queue, err: err.message }, 'reopen failed — waiting for reconnect'));
        }
      });
    });
    if (setup) await setup(ch);       // the consumer owns its queue (R6)
    channel = ch;
    returnedOf = returned;
    reopenFailures = 0;
    if (!paused) await startConsuming(ch, returned);
    logger.info({ queue, prefetch: currentPrefetch, retries: retry?.maxRetries ?? 0, paused }, 'consumer started');
  }

  async function startConsuming(ch, returned) {
    await ch.prefetch(currentPrefetch);
    ({ consumerTag } = await ch.consume(queue, (msg) => {
      if (msg === null) {
        // Broker cancelled us (e.g. queue deleted). Closing the channel triggers the reopen,
        // and setup re-declares the queue.
        logger.warn({ queue }, 'consumer cancelled by broker — reopening channel');
        ch.close().catch(() => {});
        return;
      }
      const task = processMessage(ch, returned, msg)
        .catch((err) => logger.error({ queue, err: err.message }, 'ack/nack failed (channel closed?)'));
      inFlight.add(task);
      task.finally(() => inFlight.delete(task));
    }, { noAck: false }));
  }

  async function stopConsuming() {
    const tag = consumerTag;
    consumerTag = null;
    if (channel && tag) await channel.cancel(tag).catch(() => {});
  }

  rabbit.onConnected(async (conn) => {
    if (!stopping) await open(conn);
  });

  return {
    name: `consumer:${queue}`,
    get inFlight() { return inFlight.size; },
    /** Test hook: the live channel (e.g. to simulate a channel-level error). */
    get channelForTesting() { return channel; },

    get paused() { return paused; },

    /**
     * Part 26.6 — BACKPRESSURE towards the broker: stop taking new messages (basic.cancel). Messages
     * already delivered finish normally; everything else waits in the queue, untouched — no retry
     * attempts burned while a dependency is known to be down.
     */
    async pause() {
      if (paused) return;
      paused = true;
      await stopConsuming();
    },

    /** Start taking messages again, optionally with another prefetch (e.g. 1 = one trial at a time). */
    async resume({ prefetch: p = prefetch } = {}) {
      if (!paused && p === currentPrefetch) return;
      paused = false;
      currentPrefetch = p;
      await stopConsuming();                  // prefetch applies to consumers started after basic.qos
      if (channel && !stopping) await startConsuming(channel, returnedOf);
    },

    /** Graceful: stop receiving, finish what we already have, then close the channel. */
    async stop() {
      stopping = true;
      if (channel && consumerTag) await channel.cancel(consumerTag).catch(() => {});
      await Promise.allSettled([...inFlight]);
      await channel?.close().catch(() => {});
      channel = null;
    },
  };
}
