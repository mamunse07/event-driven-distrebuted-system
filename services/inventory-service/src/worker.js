import http from 'node:http';
import amqplib from 'amqplib';
import {
  createRabbitConnection, purgeProcessedMessages, createKafka, createEventConsumer, createOutboxRunners, PoisonMessageError,
} from '@shopflow/messaging';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { closeHttpServer } from '@shopflow/service-kit';
import { createClockGuard } from '@shopflow/postgres';
import { createInventoryCommandConsumers } from './adapters/messaging/command-consumers.js';
import { withContractValidation } from '@shopflow/contracts';

/**
 * Worker process: message consumers, outbox publisher, saga timers.
 * Same codebase and container as the API, separate Deployment (Part 4.7).
 * Runners:
 *   Part 9  — RabbitMQ consumers → commandHandlers (Reserve/Release/Commit)
 *   Part 10 — delayed retries (in the consumers) + inbox janitor
 *   Part 11 — Kafka consumer → catalogEventHandlers (ProductCreated/Updated) — wired only in Part 17 (erratum)
 *   Part 16 — expired-reservation sweeper (reservationSweeper)
 *   Part 17 — outbox publisher (events → Kafka)
 *   Part 20 — hourly ledger check: stock_items.on_hand must equal SUM(stock_movements.delta) (ADR-009)
 */
const config = loadConfig();
if (!config.RABBITMQ_URL) throw new Error('RABBITMQ_URL is required for the worker');
if (!config.KAFKA_BROKERS) throw new Error('KAFKA_BROKERS is required for the worker');
const { logger, lifecycle, pool, readiness, commandHandlers, catalogEventHandlers, sweepExpiredReservations, stock } = buildContainer(config);

const rabbit = createRabbitConnection({
  url: config.RABBITMQ_URL, connect: amqplib.connect, name: `${config.SERVICE_NAME}-worker`, logger,
});
const kafka = createKafka({
  brokers: config.KAFKA_BROKERS, clientId: `${config.SERVICE_NAME}-worker`, logger,
  tls: config.KAFKA_TLS, tlsCaFile: config.KAFKA_TLS_CA_FILE,                     // Part 34: MSK TLS
});
// Outbox → Kafka (inventory publishes events only; it SENDS no commands)
const outbox = createOutboxRunners({
  pool, service: config.SERVICE_NAME, kafka, logger,
  pollIntervalMs: config.OUTBOX_POLL_MS, batchSize: config.OUTBOX_BATCH_SIZE, retentionDays: config.OUTBOX_RETENTION_DAYS,
});
// Replicated catalog data (Part 6.4): every announced SKU gets a stock row. Idempotent (ON CONFLICT DO NOTHING).
const catalogConsumer = createEventConsumer({
  kafka, groupId: `${config.SERVICE_NAME}.catalog-replica`, topics: ['catalog.product-events.v1'], logger,
  // Part 38.18: contract checked first — a broken ProductCreated is poison, not a TypeError retried as transient
  handle: withContractValidation(async (envelope) => catalogEventHandlers[envelope.eventType]?.(envelope) ?? { ignored: envelope.eventType },
    { poison: (m) => new PoisonMessageError(m) }),
});

// Consumers register their onConnected hooks now; channels open when rabbit starts.
const consumers = createInventoryCommandConsumers({
  rabbit, commandHandlers, logger, prefetch: config.RABBITMQ_PREFETCH,
});

// Inbox janitor: hourly, delete processed_messages rows older than the retention window.
let janitorTimer = null;
const inboxJanitor = {
  name: 'inbox-janitor',
  async start() {
    const run = async () => {
      try {
        const olderThan = new Date(Date.now() - config.INBOX_RETENTION_DAYS * 86_400_000);
        const deleted = await purgeProcessedMessages(pool, { consumer: 'inventory-service', olderThan });
        if (deleted > 0) logger.info({ deleted }, 'inbox rows purged');
      } catch (err) {
        logger.warn({ err: err.message }, 'inbox purge failed — will try again next hour');
      }
    };
    janitorTimer = setInterval(run, 60 * 60_000);
    janitorTimer.unref();
  },
  async stop() { clearInterval(janitorTimer); },
};

// Part 26.5: the sweeper compares expires_at (written by ANOTHER pod's clock) with ours — only while our
// clock agrees with the database's. A pod running 5 min fast would release stock of paying customers.
const clockGuard = createClockGuard({ pool, maxSkewMs: config.MAX_CLOCK_SKEW_MS, logger });

// Reservation TTL sweeper (Part 16.5): every 30 s. Safe on every replica (decides under row locks).
let sweeperTimer = null;
const reservationSweeper = {
  name: 'reservation-sweeper',
  async start() {
    sweeperTimer = setInterval(() => {
      clockGuard.run('reservation-sweeper', () => sweepExpiredReservations())
        .catch((err) => logger.warn({ err: err.message }, 'reservation sweep failed — next run in 30 s'));
    }, 30_000);
    sweeperTimer.unref();
  },
  async stop() { clearInterval(sweeperTimer); },
};

// Ledger check (Part 20, ADR-009): the snapshot (on_hand) must equal the fold of the ledger.
// A mismatch is never "fixed" automatically: a human finds out which side is wrong (runbook:
// tools/stock-ledger.js). Read-only, so every replica may run it; once an hour is plenty.
let ledgerTimer = null;
const ledgerCheck = {
  name: 'ledger-check',
  async start() {
    ledgerTimer = setInterval(async () => {
      try {
        const bad = await stock.ledgerMismatches(pool, { limit: 20 });
        if (bad.length > 0) logger.error({ mismatches: bad }, 'stock ledger mismatch — on_hand differs from SUM(movements)');
      } catch (err) { logger.warn({ err: err.message }, 'ledger check failed — next run in 1 h'); }
    }, 60 * 60_000);
    ledgerTimer.unref();
  },
  async stop() { clearInterval(ledgerTimer); },
};

/** @type {{ name: string, start: () => Promise<void>, stop: () => Promise<void> }[]} */
const runners = [
  clockGuard,
  { name: 'rabbitmq', start: () => rabbit.start(), stop: () => rabbit.stop() },
  // Consumers start with the connection; stop() = cancel + finish in-flight + close channel.
  ...consumers.map((consumer) => ({ name: consumer.name, start: async () => {}, stop: () => consumer.stop() })),
  inboxJanitor,
  reservationSweeper,
  ledgerCheck,
  ...outbox.runners,
  { name: 'catalog-consumer', start: () => catalogConsumer.start(), stop: () => catalogConsumer.stop() },
];

// Workers have no public API, but Kubernetes still needs probes.
const healthServer = http.createServer(async (req, res) => {
  if (req.url === '/health/live') {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
    return;
  }
  if (req.url === '/health/ready') {
    const db = await readiness();
    const ready = db.ready && rabbit.isConnected;
    const checks = { ...db.checks, rabbitmq: rabbit.isConnected ? 'ok' : 'disconnected' };
    const outboxHealth = await outbox.health().catch((err) => ({ error: err.message }));
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' })
      .end(JSON.stringify({ status: ready ? 'ready' : 'not_ready', checks, outbox: outboxHealth }));
    return;
  }
  res.writeHead(404).end();
});
healthServer.listen(config.WORKER_HEALTH_PORT);

// Reverse order: consumers stop FIRST (finish in-flight messages), then the AMQP connection, then the pool.
lifecycle.onShutdown('runners', async () => {
  for (const runner of [...runners].reverse()) await runner.stop();
});
lifecycle.onShutdown('health-server', () => closeHttpServer(healthServer));
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.installProcessHandlers();

// Signal handlers are installed BEFORE runners start: SIGTERM while RabbitMQ is down must still work.
for (const runner of runners) {
  await runner.start();
  logger.info({ runner: runner.name }, 'runner started');
}
logger.info({ runners: runners.length, healthPort: config.WORKER_HEALTH_PORT }, 'inventory-service worker started');
