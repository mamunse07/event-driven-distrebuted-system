import { closeHttpServer } from '@shopflow/service-kit';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { migrate } from './adapters/persistence/migrate.js';
import { createHttpApp } from './adapters/http/app.js';

const config = loadConfig();
const { logger, lifecycle, pool, redis, keyManager, auth, readiness } = buildContainer(config);
await migrate(config.DATABASE_URL, logger);
await keyManager.bootstrap();                        // first start only: one ACTIVE key
redis?.start();

const app = createHttpApp({ logger, auth, keyManager, readiness, config });
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'auth-service api listening'));
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

lifecycle.onShutdown('http-server', () => closeHttpServer(server));
lifecycle.onShutdown('redis', () => redis?.stop());
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.installProcessHandlers();
