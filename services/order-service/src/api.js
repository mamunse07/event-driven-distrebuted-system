import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { createHttpApp } from './adapters/http/app.js';
import { closeHttpServer } from '@shopflow/service-kit';

const config = loadConfig();
const { logger, lifecycle, pool, catalog, useCases, auth, readiness, redis, checkoutLimiter } = buildContainer(config);
redis?.start();                                          // not awaited, not in readiness: the limiter fails open

const app = createHttpApp({
  logger, auth, useCases, readiness, checkoutLimiter,
  overload: { maxInFlight: config.MAX_IN_FLIGHT, maxEventLoopDelayMs: config.MAX_EVENT_LOOP_DELAY_MS },
  requestTimeout: { defaultMs: config.REQUEST_DEFAULT_TIMEOUT_MS, maxMs: config.REQUEST_MAX_TIMEOUT_MS },
});
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'order-service api listening'));

// Keep-alive must outlive the load balancer's idle timeout, or the LB reuses a socket we just closed (502s).
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

lifecycle.onShutdown('http-server', () => closeHttpServer(server));
lifecycle.onShutdown('http-clients', () => catalog.close());
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.onShutdown('redis', () => redis?.stop());
lifecycle.installProcessHandlers();
