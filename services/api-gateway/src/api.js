import { createRemoteJWKSet } from 'jose';
import { createLogger, createLifecycle, closeHttpServer } from '@shopflow/service-kit';
import { createRedis, createRateLimiter } from '@shopflow/cache';
import { loadConfig } from './config.js';
import { shopflowRoutes } from './routes.js';
import { createProxies } from './proxy.js';
import { createGatewayApp } from './app.js';

const config = loadConfig();
const logger = createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });

const routes = shopflowRoutes(config);
const proxies = createProxies({
  routes,
  upstreams: {
    auth: config.AUTH_SERVICE_URL,
    product: config.PRODUCT_SERVICE_URL, search: config.SEARCH_SERVICE_URL, order: config.ORDER_SERVICE_URL,
    inventory: config.INVENTORY_SERVICE_URL, payment: config.PAYMENT_SERVICE_URL,
  },
  defaultTimeoutMs: config.UPSTREAM_TIMEOUT_MS,
  logger,
});

// Part 22.3: a separate Redis (noeviction). Redis down → each instance limits locally at its share.
const redis = config.RATE_LIMIT_REDIS_URL ? createRedis({ url: config.RATE_LIMIT_REDIS_URL, logger, name: 'gateway-ratelimit' }) : null;
redis?.start();
const unreachable = { client: { eval: async () => { throw new Error('no RATE_LIMIT_REDIS_URL'); } } };
const limiter = (name, perMin) => createRateLimiter({
  redis: redis ?? unreachable, name, limit: perMin, windowMs: 60_000,
  localLimit: Math.ceil(perMin / config.GATEWAY_INSTANCES), logger,
});
const limiters = { userLimiter: limiter('gw:user', config.RATE_LIMIT_USER_PER_MIN), anonymousLimiter: limiter('gw:ip', config.RATE_LIMIT_ANONYMOUS_PER_MIN) };

const auth = {
  jwks: createRemoteJWKSet(new URL(config.JWKS_URL), { cacheMaxAge: 10 * 60_000 }),   // Part 4: JWKS cached 10 min
  issuer: config.JWT_ISSUER,
  audience: config.JWT_AUDIENCE,
};

const app = createGatewayApp({ logger, routes, proxies, auth, limiters, config, isShuttingDown: () => lifecycle.isShuttingDown });
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT, routes: routes.length }, 'api-gateway listening'));
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000;                       // slow-loris: a request must ARRIVE within 30 s

lifecycle.onShutdown('http-server', () => closeHttpServer(server));
lifecycle.onShutdown('upstream-agents', () => proxies.close());
lifecycle.onShutdown('redis', () => redis?.stop());
lifecycle.installProcessHandlers();
