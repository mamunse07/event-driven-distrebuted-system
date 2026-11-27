import express from 'express';
import helmet from 'helmet';
import { requestContext, authenticate, HttpError } from '@shopflow/service-kit';
import { deadline, loadShedder } from '@shopflow/resilience';
import { errorHandler } from './middleware/error-handler.js';
import { orderRoutes } from './routes.js';

/**
 * Express app factory. Knows HTTP — nothing about PostgreSQL or Kafka.
 * @param {{ logger, auth: { jwks, issuer, audience }, useCases, readiness: () => Promise<{ready: boolean, checks: object}> }} deps
 */
export function createHttpApp({
  logger, auth, useCases, readiness, checkoutLimiter = null,
  overload = { maxInFlight: 64, maxEventLoopDelayMs: 250 },          // Part 25.3 (config: MAX_IN_FLIGHT, …)
  requestTimeout = { defaultMs: 5_000, maxMs: 10_000 },              // Part 25.6 (config: REQUEST_*_TIMEOUT_MS)
}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);             // behind the gateway / load balancer: real client IP
  app.use(helmet());
  app.use(express.json({ limit: '32kb' }));
  app.use(requestContext({ logger }));
  // Part 25: shed before any work (cheapest refusal), then turn the caller's x-timeout-ms into req.deadline.
  // Both skip /health/*: an overloaded pod is busy, not dead.
  const shedder = overload ? loadShedder({ ...overload, retryAfterS: 1 }) : null;
  if (shedder) app.use(shedder);
  const applyDeadline = deadline(requestTimeout);
  app.use((req, res, next) => (req.path.startsWith('/health/') ? next() : applyDeadline(req, res, next)));
  app.locals.shedder = shedder;

  // Probes: unauthenticated, cheap, never logged as errors by the LB
  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (req, res) => {
    const { ready, checks } = await readiness();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  app.use(authenticate(auth));
  app.use(orderRoutes(useCases, { checkoutLimiter }));

  app.use((req, res, next) => next(new HttpError(404, 'NOT_FOUND', `no route for ${req.method} ${req.path}`)));
  app.use(errorHandler());
  return app;
}
