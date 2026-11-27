import http from 'node:http';
import { createLogger, createLifecycle, closeHttpServer } from '@shopflow/service-kit';
import { createKafka, createRetryingConsumer, ensureRetryTopics, PoisonMessageError } from '@shopflow/messaging';
import { withContractValidation } from '@shopflow/contracts';
import { createPool, ping } from '@shopflow/postgres';
import { loadConfig, orderFactsGroupId } from './config.js';
import { makeOrderFactsProjection } from './application/order-facts-projection.js';

/**
 * reporting-service worker: ordering.order-events.v1 → order_facts.
 * Part 12: non-blocking retries (retry topics + DLT) — safe here because the projection is an
 * order-insensitive idempotent upsert — and a backpressure gate on the database's health.
 */
const config = loadConfig();
const logger = createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
const pool = createPool({ connectionString: config.DATABASE_URL, max: config.DATABASE_POOL_MAX, applicationName: config.SERVICE_NAME });

const kafka = createKafka({
  brokers: config.KAFKA_BROKERS, clientId: `${config.SERVICE_NAME}-worker`, logger,
  tls: config.KAFKA_TLS, tlsCaFile: config.KAFKA_TLS_CA_FILE,                     // Part 34: MSK TLS
});
const groupId = orderFactsGroupId(config);
const RETRY_TIERS_MS = [1_000, 10_000, 60_000];

// Backpressure gate: DB down → pause partitions instead of burning every record through the retry
// topics into the DLT. Cached for 1 s so we do not ping per record.
let dbHealthy = { ok: true, at: 0 };
const dbGate = async () => {
  if (Date.now() - dbHealthy.at > 1_000) dbHealthy = { ok: await ping(pool).then(() => true, () => false), at: Date.now() };
  return dbHealthy.ok;
};

const consumer = createRetryingConsumer({
  kafka,
  groupId,
  topics: ['ordering.order-events.v1'],
  handle: withContractValidation(makeOrderFactsProjection({ pool }), { poison: (m) => new PoisonMessageError(m) }),   // Part 38.18: a broken contract is poison, not transient
  tiersMs: RETRY_TIERS_MS,
  concurrency: config.KAFKA_CONCURRENCY,     // ≤ partitions (12); per partition still strictly sequential
  gate: dbGate,
  logger,
});

const healthServer = http.createServer(async (req, res) => {
  if (req.url === '/health/live') return res.writeHead(200).end('{"status":"ok"}');
  if (req.url === '/health/ready') {
    const ok = !lifecycle.isShuttingDown && await ping(pool).then(() => true, () => false);   // Part 31.6: not ready while shutting down
    return res.writeHead(ok ? 200 : 503).end(JSON.stringify({ status: ok ? 'ready' : 'not_ready', consumer: { ...consumer.stats, maxRecordAgeMs: consumer.maxRecordAgeMs } }));
  }
  return res.writeHead(404).end();
});
healthServer.listen(config.WORKER_HEALTH_PORT);

lifecycle.onShutdown('kafka-consumer', () => consumer.stop());
lifecycle.onShutdown('health-server', () => closeHttpServer(healthServer));
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.installProcessHandlers();

// Retry/DLT topics belong to this consumer group; production creates them as code (Part 34).
const admin = kafka.admin();
await admin.connect();
await ensureRetryTopics(admin, { groupId, tiersMs: RETRY_TIERS_MS, replicationFactor: config.KAFKA_RETRY_TOPIC_REPLICATION });
await admin.disconnect();

await consumer.start();
logger.info({ groupId, retryTopics: consumer.topics }, 'reporting-service worker started');
