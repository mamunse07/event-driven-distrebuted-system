import http from 'node:http';
import { MongoClient } from 'mongodb';
import { createLogger, createLifecycle, closeHttpServer } from '@shopflow/service-kit';
import { createKafka, createRetryingConsumer, ensureRetryTopics, PoisonMessageError } from '@shopflow/messaging';
import { withContractValidation } from '@shopflow/contracts';
import { loadConfig, SEARCH_TOPICS, indexerGroupId } from './config.js';
import { createMongoSearchStore } from './adapters/store/mongo-store.js';
import { makeSearchIndexer } from './application/search-indexer.js';

/** search-service worker (Part 11): product + stock events → search_documents. The search API: src/api.js (Part 19). */
const config = loadConfig();
const logger = createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });

const mongo = new MongoClient(config.MONGO_URL, { appName: config.SERVICE_NAME });
await mongo.connect();
const store = createMongoSearchStore(mongo.db());
await store.init();

const kafka = createKafka({
  brokers: config.KAFKA_BROKERS, clientId: `${config.SERVICE_NAME}-worker`, logger,
  tls: config.KAFKA_TLS, tlsCaFile: config.KAFKA_TLS_CA_FILE,                     // Part 34: MSK TLS
});
const groupId = indexerGroupId(config);
const RETRY_TIERS_MS = [1_000, 10_000, 60_000];
// Non-blocking retries are safe: every side is version-guarded and the document is rebuilt with CAS,
// so a retried record arriving after newer ones is simply "stale" (Part 11.10).
const consumer = createRetryingConsumer({
  kafka,
  groupId,
  topics: SEARCH_TOPICS,
  handle: withContractValidation(makeSearchIndexer({ store, logger }), { poison: (m) => new PoisonMessageError(m) }),   // Part 38.18: a broken contract is poison, not transient
  tiersMs: RETRY_TIERS_MS,
  concurrency: config.KAFKA_CONCURRENCY,
  gate: () => mongo.db().command({ ping: 1 }).then(() => true, () => false),
  logger,
});

const healthServer = http.createServer(async (req, res) => {
  if (req.url === '/health/live') return res.writeHead(200).end('{"status":"ok"}');
  if (req.url === '/health/ready') {
    const ok = !lifecycle.isShuttingDown && await mongo.db().command({ ping: 1 }).then(() => true, () => false);   // Part 31.6: not ready while shutting down
    return res.writeHead(ok ? 200 : 503).end(JSON.stringify({ status: ok ? 'ready' : 'not_ready', consumer: { ...consumer.stats, maxRecordAgeMs: consumer.maxRecordAgeMs } }));
  }
  return res.writeHead(404).end();
});
healthServer.listen(config.WORKER_HEALTH_PORT);

lifecycle.onShutdown('kafka-consumer', () => consumer.stop());
lifecycle.onShutdown('health-server', () => closeHttpServer(healthServer));
lifecycle.onShutdown('mongo', () => mongo.close());
lifecycle.installProcessHandlers();

const admin = kafka.admin();
await admin.connect();
await ensureRetryTopics(admin, { groupId, tiersMs: RETRY_TIERS_MS, replicationFactor: config.KAFKA_RETRY_TOPIC_REPLICATION });
await admin.disconnect();

await consumer.start();
logger.info({ groupId, retryTopics: consumer.topics }, 'search-service worker started');
