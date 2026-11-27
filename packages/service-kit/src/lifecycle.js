import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Process lifecycle: ordered shutdown hooks with a hard deadline.
 *
 * Kubernetes sends SIGTERM, then SIGKILL after terminationGracePeriodSeconds (default 30s).
 * Our sequence:
 *   1. mark NOT READY      → readiness probe fails, load balancer stops sending traffic
 *   2. drain delay         → give endpoints/LB time to notice (SHUTDOWN_DRAIN_MS)
 *   3. close HTTP server   → finish in-flight requests, refuse new ones
 *   4. close resources     → DB pool, broker connections
 */
export function createLifecycle({ logger, drainMs, timeoutMs }) {
  const hooks = [];
  let shuttingDown = false;

  const lifecycle = {
    get isShuttingDown() {
      return shuttingDown;
    },

    /** Hooks run in registration order. */
    onShutdown(name, fn) {
      hooks.push({ name, fn });
    },

    async shutdown(reason) {
      if (shuttingDown) return;
      shuttingDown = true; // readiness flips immediately
      logger.info({ reason }, 'shutdown started');

      const deadline = setTimeout(() => {
        logger.fatal({ timeoutMs }, 'shutdown deadline exceeded, forcing exit');
        process.exit(1);
      }, timeoutMs);
      deadline.unref();

      if (drainMs > 0) await sleep(drainMs);
      for (const { name, fn } of hooks) {
        try {
          await fn();
          logger.info({ hook: name }, 'shutdown hook completed');
        } catch (err) {
          logger.error({ err, hook: name }, 'shutdown hook failed');
        }
      }
      clearTimeout(deadline);
      logger.info('shutdown complete');
    },

    installProcessHandlers() {
      for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => lifecycle.shutdown(signal).then(() => process.exit(0)));
      }
      // A crashed invariant leaves the process in an unknown state: log, drain, exit non-zero.
      for (const event of ['uncaughtException', 'unhandledRejection']) {
        process.on(event, (err) => {
          logger.fatal({ err }, event);
          lifecycle.shutdown(event).finally(() => process.exit(1));
        });
      }
    },
  };
  return lifecycle;
}

/** Promise wrapper for http.Server#close that also drops idle keep-alive sockets. */
export function closeHttpServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeIdleConnections();
  });
}
