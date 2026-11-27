import http from 'node:http';
import { closeHttpServer } from '@shopflow/service-kit';
import { createClockGuard } from '@shopflow/postgres';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';

/**
 * auth-service worker (Part 23):
 *   every minute  key promotion (PENDING → ACTIVE after KEY_PUBLISH_BEFORE_USE_MS) and pruning of retired keys
 *   every hour    purge refresh-token families past their absolute expiry
 * Safe on every replica: promotion takes a transaction-scoped advisory lock; purges are idempotent.
 */
const config = loadConfig();
const { logger, lifecycle, pool, keyManager, auth, readiness } = buildContainer(config);

const every = (ms, name, fn) => {
  const t = setInterval(() => fn().catch((err) => logger.warn({ err: err.message, job: name }, 'job failed — will retry')), ms);
  t.unref();
  return t;
};
// Part 26.5: promotion compares key timestamps with our clock; a fast clock would activate a key before
// verifiers have its JWKS (Part 23.2 lab: 17–34 of 51 tokens rejected). Only with a verified clock.
const clockGuard = createClockGuard({ pool, maxSkewMs: config.MAX_CLOCK_SKEW_MS, logger });
await clockGuard.start();
const timers = [
  every(60_000, 'key-promotion', () => clockGuard.run('key-promotion', () => keyManager.promote())),
  every(60 * 60_000, 'refresh-token-purge', async () => {
    const n = await auth.purgeExpiredRefreshTokens();
    if (n > 0) logger.info({ deleted: n }, 'expired refresh tokens purged');
  }),
];

const health = http.createServer(async (req, res) => {
  if (req.url === '/health/live') return res.writeHead(200).end('{"status":"ok"}');
  if (req.url === '/health/ready') { const r = await readiness(); return res.writeHead(r.ready ? 200 : 503).end(JSON.stringify(r)); }
  return res.writeHead(404).end();
});
health.listen(config.WORKER_HEALTH_PORT);
logger.info('auth-service worker started');

lifecycle.onShutdown('timers', () => { timers.forEach(clearInterval); return clockGuard.stop(); });
lifecycle.onShutdown('health-server', () => closeHttpServer(health));
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.installProcessHandlers();
