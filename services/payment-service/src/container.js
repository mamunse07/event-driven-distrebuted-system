import { createLogger, createLifecycle } from '@shopflow/service-kit';
import { createPgInbox } from '@shopflow/messaging';
import { createPool, makeUnitOfWork, ping } from './adapters/persistence/db.js';
import { createPaymentRepository } from './adapters/persistence/payment.repository.js';
import { createOutboxRepository } from './adapters/persistence/outbox.repository.js';
import { createFakePayFast } from './adapters/psp/fake-payfast.js';
import { withPspCircuit } from './adapters/psp/psp-circuit.js';
import { makeProcessPayment } from './application/process-payment.js';
import { makeRefundPayment } from './application/refund-payment.js';
import { makePspOutcomes } from './application/psp-outcomes.js';
import { ids, systemClock } from './infrastructure/ids.js';

export function buildContainer(config, overrides = {}) {
  const logger = overrides.logger
    ?? createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
  const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
  const pool = overrides.pool ?? createPool({
    connectionString: config.DATABASE_URL, max: config.DATABASE_POOL_MAX, applicationName: config.SERVICE_NAME,
    behindPooler: config.DATABASE_BEHIND_POOLER,
  });
  pool.on('error', (err) => logger.error({ err }, 'idle PostgreSQL client error'));

  const psp = overrides.psp ?? createFakePayFast({
    latency: { ms: config.PSP_FAKE_LATENCY_MS, window: config.PSP_FAKE_LATENCY_WINDOW?.split('-').map(Number) ?? null },
  });
  const pspWithCircuit = withPspCircuit(psp, { logger, options: overrides.pspCircuit });   // Part 25.2
  const payments = createPaymentRepository(pool);
  const deps = {
    unitOfWork: makeUnitOfWork(pool),
    payments,
    outbox: createOutboxRepository(),
    inbox: createPgInbox({ consumer: 'payment-service' }),
    psp: pspWithCircuit,
    clock: overrides.clock ?? systemClock,
    ids,
    logger,
  };
  const processPayment = makeProcessPayment(deps);
  const refundPayment = makeRefundPayment(deps);      // Part 16: compensation of a late payment
  const pspOutcomes = makePspOutcomes(deps);          // Part 18.3: webhooks + reconciliation

  async function readiness() {
    if (lifecycle.isShuttingDown) return { ready: false, checks: { shutdown: 'in_progress' } };
    try {
      await ping(pool);
      return { ready: true, checks: { database: 'ok' } };
    } catch {
      return { ready: false, checks: { database: 'unreachable' } };
    }
  }

  return { config, logger, lifecycle, pool, psp, pspCircuit: pspWithCircuit.circuit, payments, processPayment, refundPayment, pspOutcomes, readiness };
}
