import { closeHttpServer } from '@shopflow/service-kit';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { createHttpApp } from './adapters/http/app.js';

/** payment-service API process (Part 18): PayFast webhooks + health. Scales separately from the worker. */
const config = loadConfig();
if (!config.PAYFAST_WEBHOOK_SECRET) throw new Error('PAYFAST_WEBHOOK_SECRET is required for the API');
const { logger, lifecycle, pool, pspOutcomes, readiness } = buildContainer(config);

const app = createHttpApp({ logger, pspOutcomes, readiness, webhookSecret: config.PAYFAST_WEBHOOK_SECRET, toleranceS: config.WEBHOOK_TOLERANCE_S });
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'payment-service api listening'));
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

lifecycle.onShutdown('http-server', () => closeHttpServer(server));
lifecycle.onShutdown('postgres-pool', () => pool.end());
lifecycle.installProcessHandlers();
