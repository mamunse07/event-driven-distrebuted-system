import { createRemoteJWKSet } from 'jose';
import { v7 as uuidv7 } from 'uuid';
import { createLogger, createLifecycle, closeHttpServer } from '@shopflow/service-kit';
import { createRedis, createCache } from '@shopflow/cache';
import { loadConfig } from './config.js';
import { connectMongo } from './db/mongo.js';
import { createProductRepository } from './repositories/product.repository.js';
import { createOutboxRepository } from './repositories/outbox.repository.js';
import { createProductService } from './services/product.service.js';
import { createHttpApp } from './app.js';

// Layered service: the composition root lives in the entrypoint — small enough not to need a container.js
const config = loadConfig();
const logger = createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });

// Part 21: product pages from Redis (cache-aside, keyspace `cache:product:{id}`, Part 0 §8.3).
// NOT part of readiness: a Redis outage makes the service slower, never unavailable.
const redis = config.REDIS_URL ? createRedis({ url: config.REDIS_URL, logger, name: 'product-cache' }) : null;
redis?.start();
const cache = redis ? createCache({ redis, namespace: 'cache:product', logger, ttlMs: config.CACHE_TTL_MS, staleIfErrorMs: config.CACHE_STALE_IF_ERROR_MS }) : null;

const mongo = await connectMongo({ url: config.MONGO_URL, dbName: config.MONGO_DB_NAME, appName: config.SERVICE_NAME });
const productService = createProductService({
  products: createProductRepository(mongo.db),
  outbox: createOutboxRepository(mongo.db),
  runInTransaction: mongo.runInTransaction,
  clock: { now: () => new Date() },
  ids: { productId: () => `prd_${uuidv7()}`, messageId: () => uuidv7() },
  cache,
  cursorFormat: config.CURSOR_FORMAT,
});

async function readiness() {
  if (lifecycle.isShuttingDown) return { ready: false, checks: { shutdown: 'in_progress' } };
  try {
    await mongo.ping();
    return { ready: true, checks: { mongodb: 'ok' } };
  } catch {
    return { ready: false, checks: { mongodb: 'unreachable' } };
  }
}

const auth = {
  jwks: createRemoteJWKSet(new URL(config.JWKS_URL), { cacheMaxAge: 10 * 60_000 }),
  issuer: config.JWT_ISSUER,
  audience: config.JWT_AUDIENCE,
};

const app = createHttpApp({ logger, auth, productService, readiness });
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'product-service api listening'));
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

lifecycle.onShutdown('http-server', () => closeHttpServer(server));
lifecycle.onShutdown('mongodb', () => mongo.close());
lifecycle.onShutdown('redis', () => redis?.stop());
lifecycle.installProcessHandlers();
