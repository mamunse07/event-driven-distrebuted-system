import { setTimeout as sleep } from 'node:timers/promises';

/**
 * One AMQP connection per process (channels are cheap, connections are not).
 * Reconnects with exponential backoff + jitter; every registered `onConnected`
 * listener runs again after a reconnect so channels and consumers are recreated.
 *
 * @param {{ url: string, connect: (url: string, opts?: object) => Promise<any>,
 *           name: string, logger?: object, baseDelayMs?: number, maxDelayMs?: number }} options
 *   `connect` is amqplib's connect in production, @onify/fake-amqplib's in tests.
 */
export function createRabbitConnection({ url, connect, name, logger = console, baseDelayMs = 500, maxDelayMs = 15_000 }) {
  const listeners = [];
  let connection = null;
  let closing = false;
  let connecting = null;

  async function openWithRetry() {
    for (let attempt = 1; !closing; attempt += 1) {
      try {
        const conn = await connect(url, { clientProperties: { connection_name: name } });
        if (closing) { await conn.close().catch(() => {}); return null; } // stop() raced with connect
        conn.on('error', (err) => logger.error({ err: err.message }, 'rabbitmq connection error'));
        conn.on('close', () => {
          connection = null;
          if (!closing) {
            logger.warn('rabbitmq connection closed unexpectedly — reconnecting');
            connecting = openWithRetry();
          }
        });
        connection = conn;
        for (const listener of listeners) await listener(conn);
        logger.info({ attempt }, 'rabbitmq connected');
        return conn;
      } catch (err) {
        const delay = Math.round(Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)));
        logger.warn({ attempt, delayMs: delay, err: err.message }, 'rabbitmq connect failed');
        await sleep(delay);
      }
    }
    return null;
  }

  return {
    name,
    get isConnected() { return connection !== null; },

    /**
     * Runs on every (re)connect. Registered AFTER start() (Part 17: a publisher created late),
     * it also runs right away on the current connection, instead of waiting for a reconnect.
     */
    onConnected(listener) {
      listeners.push(listener);
      if (connection) Promise.resolve(listener(connection)).catch((err) => logger.error({ err: err.message }, 'onConnected listener failed'));
    },

    async start() {
      connecting = openWithRetry();
      await connecting;
    },

    /** Test/ops hook: simulate a broker-side disconnect. */
    async dropConnectionForTesting() {
      await connection?.close();
    },

    async waitUntilConnected() {
      while (!connection && !closing) await (connecting ?? sleep(10));
    },

    async stop() {
      closing = true;
      await connection?.close().catch(() => {});
      connection = null;
    },
  };
}
