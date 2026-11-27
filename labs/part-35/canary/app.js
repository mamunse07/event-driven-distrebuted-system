#!/usr/bin/env node
/**
 * Part 35.5 lab — a stand-in for one order-service API pod, instrumented EXACTLY like the real ones: the
 * service-kit request middleware and the observability package's RED histogram
 * (http_server_request_duration_seconds{service="order-service", route, method, status_class}).
 * Only the behaviour is fake, switchable per process — a "release" with a bug:
 *
 *   PORT, METRICS_PORT      where it listens
 *   FAIL_RATE               share of requests answered 500 (a bad release)
 *   EXTRA_LATENCY_MS        added to every request (a slow release)
 */
import express from 'express';
import { createLogger, requestContext } from '@shopflow/service-kit';
import { initProcessMetrics, startMetricsServer } from '@shopflow/observability';

const FAIL_RATE = Number(process.env.FAIL_RATE ?? 0);
const EXTRA = Number(process.env.EXTRA_LATENCY_MS ?? 0);
const logger = createLogger({ service: 'order-service', level: 'silent', environment: 'lab' });
initProcessMetrics({ service: 'order-service', version: process.env.SERVICE_VERSION ?? 'lab' });
startMetricsServer({ port: Number(process.env.METRICS_PORT), host: '127.0.0.1' });

const app = express();
app.use(requestContext({ logger }));
app.get('/orders/:id', async (req, res) => {
  // ~5–15 ms of "work", like a primary-key read
  await new Promise((r) => setTimeout(r, 5 + Math.random() * 10 + EXTRA));
  if (Math.random() < FAIL_RATE) return res.status(500).json({ type: 'about:blank', title: 'Internal Server Error' });
  return res.json({ id: req.params.id, status: 'CONFIRMED' });
});
app.listen(Number(process.env.PORT), '127.0.0.1');
