import { randomBytes } from 'node:crypto';
import { gauge } from '@shopflow/observability';
import { createRemoteJWKSet } from 'jose';
import { createLogger, createLifecycle, createServiceTokenProvider } from '@shopflow/service-kit';
import { ids, systemClock } from './infrastructure/ids.js';
import { createPool, makeUnitOfWork, ping, assertMigrated } from './adapters/persistence/db.js';
import { REQUIRED_MIGRATIONS } from './adapters/persistence/migrate.js';
import { createOrderRepository } from './adapters/persistence/order.repository.js';
import { createIdempotencyRepository } from './adapters/persistence/idempotency.repository.js';
import { createOutboxRepository } from './adapters/persistence/outbox.repository.js';
import { createTokenSealer } from './adapters/persistence/token-sealer.js';
import { createSagaRepository } from './adapters/persistence/saga.repository.js';
import { createTimelineRepository } from './adapters/persistence/timeline.repository.js';
import { observeCheckoutCompletion } from './adapters/metrics/checkout-metrics.js';
import { createPgInbox } from '@shopflow/messaging';
import { openFeatureFlags, noFlags } from '@shopflow/feature-flags';
import { createRedis, createRateLimiter } from '@shopflow/cache';
import { createHttpCatalogClient } from './adapters/catalog/http-catalog-client.js';
import { makePlaceOrder } from './application/place-order.js';
import { makeGetOrder } from './application/get-order.js';
import { makeListMyOrders } from './application/list-my-orders.js';
import { makeGetOrderTimeline } from './application/get-order-timeline.js';
import { makeCheckoutSaga, DEFAULT_SAGA_TIMEOUTS } from './application/checkout-saga.js';

/**
 * Composition root: the ONLY place that knows concrete implementations.
 * Tests pass `overrides` to swap adapters (e.g. a fake catalog, a local JWKS).
 */
export function buildContainer(config, overrides = {}) {
  const logger = overrides.logger
    ?? createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
  const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });

  const pool = overrides.pool ?? createPool({
    connectionString: config.DATABASE_URL,
    max: config.DATABASE_POOL_MAX,
    applicationName: config.SERVICE_NAME,
    behindPooler: config.DATABASE_BEHIND_POOLER,   // Part 27.2
  });
  pool.on('error', (err) => logger.error({ err }, 'idle PostgreSQL client error'));

  const orders = createOrderRepository(pool);
  const serviceToken = config.AUTH_TOKEN_URL && config.SERVICE_CLIENT_SECRET
    ? createServiceTokenProvider({ tokenUrl: config.AUTH_TOKEN_URL, clientId: config.SERVICE_CLIENT_ID, clientSecret: config.SERVICE_CLIENT_SECRET, scope: 'catalog.prices:read' })
    : null;
  if (!serviceToken && config.NODE_ENV === 'production') throw new Error('AUTH_TOKEN_URL and SERVICE_CLIENT_SECRET are required in production (Part 23.5)');
  const catalog = overrides.catalog ?? createHttpCatalogClient({
    serviceToken,
    baseUrl: config.PRODUCT_SERVICE_URL,
    timeoutMs: config.PRODUCT_SERVICE_TIMEOUT_MS,
    deadlineMs: config.PRODUCT_SERVICE_DEADLINE_MS,
    maxAttempts: config.PRODUCT_SERVICE_MAX_ATTEMPTS,
    retryBudget: { ratio: config.PRODUCT_SERVICE_RETRY_BUDGET_RATIO },
    maxConcurrent: config.PRODUCT_SERVICE_MAX_CONCURRENT,
    maxQueue: config.PRODUCT_SERVICE_MAX_QUEUE,
    // Part 25.7 chaos finding: a 10 s window remembers the healthy past, so at 20 req/s the circuit
    // opened ~4 s into an outage. The window decides how fast it can react.
    breaker: { rollingCountTimeout: config.PRODUCT_SERVICE_BREAKER_WINDOW_MS, rollingCountBuckets: 10 },
    logger,
  });

  // Part 35.6: flags are read from a file the ConfigMap provides; without one, code defaults (old behaviour)
  const flags = overrides.flags
    ?? (config.FEATURE_FLAGS_FILE ? openFeatureFlags({ file: config.FEATURE_FLAGS_FILE, logger }) : noFlags());

  const clock = overrides.clock ?? systemClock;
  const unitOfWork = makeUnitOfWork(pool);
  const outbox = createOutboxRepository();
  // the API seals, the worker opens: both need the SAME key. Only a single-process test may use a random one.
  if (!config.PAYMENT_TOKEN_KEY && config.NODE_ENV !== 'test') throw new Error('PAYMENT_TOKEN_KEY is required (Part 28.3)');
  const sealer = createTokenSealer(config.PAYMENT_TOKEN_KEY ?? randomBytes(32));
  const sagas = overrides.sagas ?? createSagaRepository({ sealer, tokenStorage: config.PAYMENT_TOKEN_STORAGE });
  const timeline = createTimelineRepository(pool);

  // Part 16: the checkout saga orchestrator. Its reply consumer and timeout scheduler run in the worker.
  const checkoutSaga = makeCheckoutSaga({
    onCompleted: overrides.onCheckoutCompleted ?? observeCheckoutCompletion,          // Part 30.1 completion SLI
    unitOfWork, orders, sagas, outbox, clock, ids, logger, timeline,
    inbox: createPgInbox({ consumer: 'order-service' }),
    timeouts: { ...DEFAULT_SAGA_TIMEOUTS, ...overrides.sagaTimeouts },
  });

  const useCases = {
    placeOrder: makePlaceOrder({
      catalog,
      unitOfWork,
      orders,
      idempotency: createIdempotencyRepository(pool),
      outbox,
      clock,
      ids,
      saga: checkoutSaga,
      timeline,
      flags,
    }),
    getOrder: makeGetOrder({ orders }),
    listMyOrders: makeListMyOrders({ orders, cursorFormat: config.CURSOR_FORMAT }),
    getOrderTimeline: makeGetOrderTimeline({ orders, timeline }),
  };

  const auth = {
    jwks: overrides.jwks ?? createRemoteJWKSet(new URL(config.JWKS_URL), { cacheMaxAge: 10 * 60_000 }),
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
  };

  /**
   * Part 28.4 startup gate: has the migration job applied what this release needs? Checked until it is
   * true once, then remembered (migrations are never un-applied while we run).
   */
  let schemaOk = false;
  async function schemaReady() {
    if (schemaOk) return true;
    try { await assertMigrated(pool, overrides.requiredMigrations ?? REQUIRED_MIGRATIONS); schemaOk = true; } catch (err) {
      logger.warn({ err: err.message }, 'database schema is behind this release — not ready');
    }
    // Part 29: a rollout that stalls on "schema behind" is visible on a dashboard, not only in a pod's log
    gauge({ name: 'shopflow_schema_ready', help: '1 when the migrations this release needs have run' }).set(schemaOk ? 1 : 0);
    return schemaOk;
  }

  /** Readiness = "send me traffic". Liveness never checks dependencies (Part 5.10). */
  async function readiness() {
    if (lifecycle.isShuttingDown) return { ready: false, checks: { shutdown: 'in_progress' } };
    try {
      await ping(pool);
    } catch {
      return { ready: false, checks: { database: 'unreachable' } };
    }
    if (!(await schemaReady())) return { ready: false, checks: { database: 'ok', schema: 'behind' } };
    return { ready: true, checks: { database: 'ok', schema: 'ok' } };
  }

  // Part 21.4: at most CHECKOUT_RATE_LIMIT checkouts per customer per window — stops card testing
  // (bots trying stolen cards through POST /orders). Fail-OPEN: a Redis outage must not stop sales.
  const redis = overrides.redis ?? (config.REDIS_URL ? createRedis({ url: config.REDIS_URL, logger, name: 'order-ratelimit' }) : null);
  const checkoutLimiter = redis ? createRateLimiter({
    redis, name: 'order:checkout', limit: config.CHECKOUT_RATE_LIMIT, windowMs: config.CHECKOUT_RATE_WINDOW_MS, failOpen: true, logger,
  }) : null;

  return { config, logger, lifecycle, pool, catalog, useCases, auth, readiness, schemaReady, checkoutSaga, sagas, redis, checkoutLimiter };
}
