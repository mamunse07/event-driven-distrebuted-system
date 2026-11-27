import http from 'node:http';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { closeHttpServer } from '@shopflow/service-kit';
import { createClockGuard } from '@shopflow/postgres';
import amqplib from 'amqplib';
import { createKafka, createRabbitConnection, createOutboxRunners } from '@shopflow/messaging';
import { createSagaReplyConsumer, sagaGroupId } from './adapters/messaging/saga-reply-consumer.js';
import { createSagaTimeoutScheduler } from './adapters/messaging/saga-timeout-scheduler.js';
import { purgeExpiredIdempotencyKeys } from './adapters/persistence/idempotency.repository.js';
import { gauge } from '@shopflow/observability';

/**
 * Worker process: message consumers, outbox publisher, saga timers.
 * Same codebase and container as the API, separate Deployment (Part 4.7).
 * Runners:
 *   Part 16 — checkout saga: reply consumer (Kafka: inventory + payment events) and timeout scheduler
 *   Part 17 — outbox publisher: commands → RabbitMQ, events → Kafka (one active replica, advisory lock)
 *   Part 18 — hourly purge of expired Idempotency-Keys
 */
const config = loadConfig();
if (!config.KAFKA_BROKERS) throw new Error('KAFKA_BROKERS is required for the worker');
if (!config.RABBITMQ_URL) throw new Error('RABBITMQ_URL is required for the worker (saga commands)');
const { logger, lifecycle, pool, readiness, schemaReady, checkoutSaga, sagas } = buildContainer(config);

// Part 29.4: the stuck-saga report (Part 16.5, tools/sagas.js) as metrics. overdue > 0 for 5 min → page (Part 30).
const sagasOverdue = gauge({ name: 'checkout_sagas_overdue', help: 'Running sagas past their deadline', labelNames: ['awaiting'] });
const sagasOldest = gauge({ name: 'checkout_sagas_oldest_age_seconds', help: 'Age of the oldest running saga (since the order was placed)', labelNames: ['awaiting'] });
gauge({
  name: 'checkout_sagas_running', help: 'Running checkout sagas by the reply they wait for', labelNames: ['awaiting'],
  async collect() {
    this.reset(); sagasOverdue.reset(); sagasOldest.reset();
    const rows = await sagas.summary(pool, new Date()).catch(() => []);
    for (const r of rows) {
      this.set({ awaiting: r.awaiting }, r.sagas);
      sagasOverdue.set({ awaiting: r.awaiting }, r.overdue);
      sagasOldest.set({ awaiting: r.awaiting }, r.oldest_age_s);
    }
  },
});

const kafka = createKafka({
  brokers: config.KAFKA_BROKERS, clientId: `${config.SERVICE_NAME}-worker`, logger,
  tls: config.KAFKA_TLS, tlsCaFile: config.KAFKA_TLS_CA_FILE,                     // Part 34: MSK TLS
});
const replies = createSagaReplyConsumer({
  kafka, checkoutSaga, groupId: sagaGroupId(config), logger, concurrency: config.KAFKA_CONCURRENCY,
});
// Part 26.5: saga deadlines were written by other pods' clocks; act on them only with a verified clock
const clockGuard = createClockGuard({ pool, maxSkewMs: config.MAX_CLOCK_SKEW_MS, logger });
const timeouts = createSagaTimeoutScheduler({ checkoutSaga, logger, intervalMs: config.SAGA_TIMEOUT_POLL_MS, clockGuard });

const rabbit = createRabbitConnection({ url: config.RABBITMQ_URL, connect: amqplib.connect, name: `${config.SERVICE_NAME}-worker`, logger });
const outbox = createOutboxRunners({
  pool, service: config.SERVICE_NAME, rabbit, kafka, logger,
  pollIntervalMs: config.OUTBOX_POLL_MS, batchSize: config.OUTBOX_BATCH_SIZE, retentionDays: config.OUTBOX_RETENTION_DAYS,
});

let keyPurgeTimer = null;
const idempotencyKeyPurge = {
  name: 'idempotency-key-purge',
  async start() {
    keyPurgeTimer = setInterval(() => {
      purgeExpiredIdempotencyKeys(pool, { now: new Date() })
        .then((n) => { if (n > 0) logger.info({ deleted: n }, 'expired idempotency keys purged'); })
        .catch((err) => logger.warn({ err: err.message }, 'idempotency key purge failed — next run in 1 h'));
    }, 60 * 60_000);
    keyPurgeTimer.unref();
  },
  async stop() { clearInterval(keyPurgeTimer); },
};

/** @type {{ name: string, start: () => Promise<void>, stop: () => Promise<void> }[]} */
const runners = [
  clockGuard,
  { name: 'rabbitmq', start: () => rabbit.start(), stop: () => rabbit.stop() },
  ...outbox.runners,                       // producer → publisher → purge
  { name: 'saga-replies', start: () => replies.start(), stop: () => replies.stop() },
  timeouts,
  idempotencyKeyPurge,
];

// Workers have no public API, but Kubernetes still needs probes.
const healthServer = http.createServer(async (req, res) => {
  if (req.url === '/health/live') {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
    return;
  }
  if (req.url === '/health/ready') {
    const { ready, checks } = await readiness();
    const outboxHealth = await outbox.health().catch((err) => ({ error: err.message }));
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' })
      .end(JSON.stringify({ status: ready ? 'ready' : 'not_ready', checks, outbox: outboxHealth }));
    return;
  }
  res.writeHead(404).end();
});
healthServer.listen(config.WORKER_HEALTH_PORT);

// Stop consuming FIRST (finish the in-flight message), then close resources.
lifecycle.onShutdown('runners', async () => {
  for (const runner of [...runners].reverse()) await runner.stop();
});
lifecycle.onShutdown('health-server', () => closeHttpServer(healthServer));
lifecycle.onShutdown('postgres-pool', () => pool.end());
// Signal handlers BEFORE runners start (Part 9.7): SIGTERM while Kafka is unreachable must still work.
lifecycle.installProcessHandlers();

// Part 28.4: consumers and the saga scheduler write payment_token_enc — wait for the migration job.
while (!(await schemaReady())) await new Promise((r) => { setTimeout(r, 5_000); });

for (const runner of runners) {
  await runner.start();
  logger.info({ runner: runner.name }, 'runner started');
}
logger.info({ runners: runners.length, healthPort: config.WORKER_HEALTH_PORT }, 'order-service worker started');
