import { MongoClient } from 'mongodb';
import { createLogger, createLifecycle, closeHttpServer } from '@shopflow/service-kit';
import { loadApiConfig } from './config.js';
import { createMongoSearchStore } from './adapters/store/mongo-store.js';
import { makeSearchProducts } from './application/search-products.js';
import { createHttpApp } from './adapters/http/app.js';

/** search-service API process (Part 19): the query side. Scales independently of the indexer worker. */
const config = loadApiConfig();
const logger = createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
const mongo = new MongoClient(config.MONGO_URL, { appName: `${config.SERVICE_NAME}-api`, readPreference: 'secondaryPreferred' });
await mongo.connect();
const store = createMongoSearchStore(mongo.db());

const app = createHttpApp({
  logger,
  searchProducts: makeSearchProducts({ store, cursorFormat: config.CURSOR_FORMAT }),
  // Part 31.6: not ready while shutting down, so the load balancer stops sending before the server closes
  readiness: () => (lifecycle.isShuttingDown ? false : mongo.db().command({ ping: 1 }).then(() => true, () => false)),
});
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'search-service api listening'));
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
lifecycle.onShutdown('http-server', () => closeHttpServer(server));
lifecycle.onShutdown('mongo', () => mongo.close());
lifecycle.installProcessHandlers();
