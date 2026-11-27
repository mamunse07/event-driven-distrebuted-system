import http from 'node:http';
import amqplib from 'amqplib';
import { createLogger, createLifecycle, closeHttpServer } from '@shopflow/service-kit';
import { createRabbitConnection } from '@shopflow/messaging';
import { loadConfig } from './config.js';
import { makeSendNotification } from './application/send-notification.js';
import { createConsoleEmailProvider, createConsoleSmsProvider } from './adapters/providers/console-providers.js';
import { createInMemoryDeliveryLog } from './adapters/persistence/in-memory-delivery-log.js';
import { createNotificationConsumers } from './adapters/messaging/notification-consumers.js';

/** notification-service has ONLY a worker process (catalog: processes: [worker]). */
const config = loadConfig();
const logger = createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });

const sendNotification = makeSendNotification({
  providers: { email: createConsoleEmailProvider({ logger }), sms: createConsoleSmsProvider({ logger }) },
  deliveryLog: createInMemoryDeliveryLog(),
  clock: { now: () => new Date() },
  logger,
});

const rabbit = createRabbitConnection({ url: config.RABBITMQ_URL, connect: amqplib.connect, name: `${config.SERVICE_NAME}-worker`, logger });
const consumers = createNotificationConsumers({ rabbit, sendNotification, logger, prefetch: config.RABBITMQ_PREFETCH });

const healthServer = http.createServer((req, res) => {
  if (req.url === '/health/live') return res.writeHead(200).end('{"status":"ok"}');
  if (req.url === '/health/ready') {
    const ready = rabbit.isConnected && !lifecycle.isShuttingDown;
    return res.writeHead(ready ? 200 : 503).end(JSON.stringify({ status: ready ? 'ready' : 'not_ready', checks: { rabbitmq: rabbit.isConnected ? 'ok' : 'disconnected' } }));
  }
  return res.writeHead(404).end();
});
healthServer.listen(config.WORKER_HEALTH_PORT);

// Install signal handlers BEFORE connecting: SIGTERM while the broker is down must still shut down cleanly.
lifecycle.onShutdown('consumers', async () => { for (const c of consumers) await c.stop(); });
lifecycle.onShutdown('rabbitmq', () => rabbit.stop());
lifecycle.onShutdown('health-server', () => closeHttpServer(healthServer));
lifecycle.installProcessHandlers();

await rabbit.start(); // retries with backoff until connected (or until shutdown)
logger.info({ queues: consumers.map((c) => c.name) }, 'notification-service worker started');
