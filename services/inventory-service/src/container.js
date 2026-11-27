import { createRemoteJWKSet } from 'jose';
import { createLogger, createLifecycle } from '@shopflow/service-kit';
import { ids, systemClock } from './infrastructure/ids.js';
import { createPool, makeUnitOfWork, ping } from './adapters/persistence/db.js';
import { createPgInbox } from '@shopflow/messaging';
import { createStockRepository } from './adapters/persistence/stock.repository.js';
import { createOutboxRepository } from './adapters/persistence/outbox.repository.js';
import { makeCommandHandlers } from './application/command-handlers.js';
import { makeCatalogEventHandlers } from './application/event-handlers.js';
import { makeStockUseCases } from './application/stock-queries-and-adjustments.js';
import { makeReservationSweeper } from './application/reservation-sweeper.js';

export function buildContainer(config, overrides = {}) {
  const logger = overrides.logger
    ?? createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
  const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
  const pool = overrides.pool ?? createPool({
    connectionString: config.DATABASE_URL, max: config.DATABASE_POOL_MAX, applicationName: config.SERVICE_NAME,
    behindPooler: config.DATABASE_BEHIND_POOLER,
  });
  pool.on('error', (err) => logger.error({ err }, 'idle PostgreSQL client error'));

  const deps = {
    pool,
    unitOfWork: makeUnitOfWork(pool),
    stock: createStockRepository(pool),
    outbox: createOutboxRepository(),
    clock: overrides.clock ?? systemClock,
    ids,
    inbox: createPgInbox({ consumer: 'inventory-service' }),
  };

  const useCases = makeStockUseCases(deps);
  const commandHandlers = makeCommandHandlers(deps);      // used by the worker (Part 10)
  const catalogEventHandlers = makeCatalogEventHandlers(deps); // used by the worker (Part 11)
  const sweepExpiredReservations = makeReservationSweeper({ ...deps, logger }); // worker (Part 16)

  const auth = {
    jwks: overrides.jwks ?? createRemoteJWKSet(new URL(config.JWKS_URL), { cacheMaxAge: 10 * 60_000 }),
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
  };

  async function readiness() {
    if (lifecycle.isShuttingDown) return { ready: false, checks: { shutdown: 'in_progress' } };
    try {
      await ping(pool);
      return { ready: true, checks: { database: 'ok' } };
    } catch {
      return { ready: false, checks: { database: 'unreachable' } };
    }
  }

  const { stock } = deps;                                  // worker: ledger check (Part 20)
  return { config, logger, lifecycle, pool, useCases, commandHandlers, catalogEventHandlers, sweepExpiredReservations, stock, auth, readiness };
}
