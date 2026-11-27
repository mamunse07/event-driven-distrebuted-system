import { createClient } from 'redis';

/**
 * A Redis client for CACHE-LIKE use (Part 21, ADR-006): every caller must survive Redis being slow
 * or gone. Therefore:
 *   - disableOfflineQueue: while disconnected, commands fail at once instead of piling up in memory
 *     and all succeeding (or timing out) together when Redis comes back;
 *   - reconnect forever with a capped backoff; errors are logged (rate-limited), never thrown here;
 *   - connect() does not block startup: a service starts and serves without its cache.
 */
export function createRedis({
  url, logger, name = 'redis', connectTimeoutMs = 2_000, ca,
  requireTls = process.env.REDIS_TLS_REQUIRED ? process.env.REDIS_TLS_REQUIRED === 'true' : process.env.NODE_ENV === 'production',
}) {
  // Part 37 (the Part 34 gap): ElastiCache has transit encryption and an AUTH token, so production URLs are
  // rediss://:<token>@<primary endpoint>:6379 — the endpoint NAME, because the certificate names it, not our
  // alias. ElastiCache certificates chain to a public root (Node's default store); `ca` is for other servers.
  if (requireTls && !url.startsWith('rediss://')) throw new Error(`refusing ${name}: production Redis must be rediss:// (TLS), got ${url.split('://')[0]}://`);
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: connectTimeoutMs, reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 5_000),
      ...(url.startsWith('rediss://') ? { tls: true, ...(ca ? { ca } : {}) } : {}),
    },
  });
  let lastLog = 0;
  client.on('error', (err) => {
    if (Date.now() - lastLog > 10_000) { lastLog = Date.now(); logger.warn({ err: err.message, name }, 'redis unavailable — callers fall back'); }
  });
  client.on('ready', () => logger.info({ name }, 'redis connected'));

  return {
    client,
    get isReady() { return client.isReady; },
    /** Starts connecting in the background; resolves immediately. */
    start() { client.connect().catch(() => {}); },
    async stop() {
      try {
        if (client.isReady) await client.close();
        else if (client.isOpen) client.destroy();                   // still reconnecting: no graceful QUIT possible
      } catch { /* already closed */ }
    },
  };
}

/** Rejects after `ms` — a cache call may cost the request at most this much. */
export function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`redis timeout after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}
