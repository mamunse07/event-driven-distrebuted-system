import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { createHttpApp } from './adapters/http/app.js';
import { closeHttpServer } from '@shopflow/service-kit';

const config = loadConfig();
const { logger, lifecycle, pool, useCases, auth, readiness } = buildContainer(config);

const app = createHttpApp({ logger, auth, useCases, readiness });
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'inventory-service api listening'));

// Keep-alive must outlive the load balancer's idle timeout, or the LB reuses a socket we just closed (502s).
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

lifecycle.onShutdown('http-server', () => closeHttpServer(server));
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.installProcessHandlers();
