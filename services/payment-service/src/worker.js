import http from 'node:http';
import amqplib from 'amqplib';
import { closeHttpServer } from '@shopflow/service-kit';
import { createClockGuard } from '@shopflow/postgres';
import { createRabbitConnection, createKafka, createOutboxRunners } from '@shopflow/messaging';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { createPaymentCommandConsumers, pauseWhileCircuitOpen, PAYMENT_RETRY_DELAYS_MS, PSP_CALL_TIMEOUT_MS } from './adapters/messaging/command-consumers.js';

/**
 * payment-service worker (Part 10): ProcessPayment consumer.
 * Part 16: RefundPayment consumer. Part 17: outbox publisher (events → Kafka). Later: PayFast webhooks in the API process + reconciliation (Part 18),
 * outbox publisher (Part 17).
 */
const config = loadConfig();
if (!config.RABBITMQ_URL) throw new Error('RABBITMQ_URL is required for the worker');
if (!config.KAFKA_BROKERS) throw new Error('KAFKA_BROKERS is required for the worker');
const { logger, lifecycle, pool, readiness, processPayment, refundPayment, pspOutcomes, pspCircuit } = buildContainer(config);

// Part 18.3 timing rule: reconciliation may only judge a payment no ProcessPayment call can still be working on.
const maxInFlightMs = PAYMENT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + (PAYMENT_RETRY_DELAYS_MS.length + 1) * PSP_CALL_TIMEOUT_MS;
if (config.RECONCILE_AFTER_MS <= maxInFlightMs) {
  throw new Error(`RECONCILE_AFTER_MS (${config.RECONCILE_AFTER_MS}) must exceed the ProcessPayment retry budget + PSP timeouts (${maxInFlightMs} ms)`);
}

const rabbit = createRabbitConnection({ url: config.RABBITMQ_URL, connect: amqplib.connect, name: `${config.SERVICE_NAME}-worker`, logger });
const kafka = createKafka({
  brokers: config.KAFKA_BROKERS, clientId: `${config.SERVICE_NAME}-worker`, logger,
  tls: config.KAFKA_TLS, tlsCaFile: config.KAFKA_TLS_CA_FILE,                     // Part 34: MSK TLS
});
const outbox = createOutboxRunners({
  pool, service: config.SERVICE_NAME, kafka, logger,
  pollIntervalMs: config.OUTBOX_POLL_MS, batchSize: config.OUTBOX_BATCH_SIZE, retentionDays: config.OUTBOX_RETENTION_DAYS,
});
const consumers = createPaymentCommandConsumers({ rabbit, processPayment, refundPayment, logger, prefetch: config.RABBITMQ_PREFETCH });
pauseWhileCircuitOpen({ circuit: pspCircuit, consumers, prefetch: config.RABBITMQ_PREFETCH, logger });   // Part 26.6

const healthServer = http.createServer(async (req, res) => {
  if (req.url === '/health/live') return res.writeHead(200).end('{"status":"ok"}');
  if (req.url === '/health/ready') {
    const db = await readiness();
    const ready = db.ready && rabbit.isConnected;
    const outboxHealth = await outbox.health().catch((err) => ({ error: err.message }));
    return res.writeHead(ready ? 200 : 503).end(JSON.stringify({
      status: ready ? 'ready' : 'not_ready', checks: { ...db.checks, rabbitmq: rabbit.isConnected ? 'ok' : 'disconnected' }, outbox: outboxHealth,
    }));
  }
  return res.writeHead(404).end();
});
healthServer.listen(config.WORKER_HEALTH_PORT);

// Signal handlers BEFORE connecting (Part 9.7). Order: consumers → connection → health → pool.
// Reconciliation (Part 18.3): every minute, settle INITIATED payments older than RECONCILE_AFTER_MS with PayFast.
const clockGuard = createClockGuard({ pool, maxSkewMs: config.MAX_CLOCK_SKEW_MS, logger });
let reconcileTimer = null;
const reconciliation = {
  async start() {
    await clockGuard.start();
    reconcileTimer = setInterval(() => {
      // Part 26.5: "older than RECONCILE_AFTER_MS" is judged with our clock — only while it is verified
      clockGuard.run('reconciliation', () => pspOutcomes.reconcile({ olderThanMs: config.RECONCILE_AFTER_MS }))
        .catch((err) => logger.warn({ err: err.message }, 'reconciliation failed — next run in 1 min'));
    }, 60_000);
    reconcileTimer.unref();
  },
  async stop() { clearInterval(reconcileTimer); await clockGuard.stop(); },
};

lifecycle.onShutdown('reconciliation', () => reconciliation.stop());
lifecycle.onShutdown('consumers', async () => { for (const c of consumers) await c.stop(); });
lifecycle.onShutdown('outbox', async () => { for (const r of [...outbox.runners].reverse()) await r.stop(); });
lifecycle.onShutdown('rabbitmq', () => rabbit.stop());
lifecycle.onShutdown('health-server', () => closeHttpServer(healthServer));
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.installProcessHandlers();

await rabbit.start();
for (const r of outbox.runners) await r.start();
await reconciliation.start();
logger.info('payment-service worker started');
