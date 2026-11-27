#!/usr/bin/env node
/**
 * Part 29.3 lab — a label is a TIME SERIES per value. The same 20 000 requests, recorded two ways:
 *   A. label route = the TEMPLATE  ("/orders/:id")                ← what service-kit does
 *   B. label route = the raw PATH   ("/orders/ord_01J…")          ← one innocent-looking change
 * Measured in the process: series, size of one /metrics scrape, time to render it, heap.
 * (Prometheus pays again for every series: memory, index, and the remote storage bill.)
 *   node --expose-gc labs/part-29/cardinality-lab.js
 */
import client from 'prom-client';
import { randomUUID } from 'node:crypto';

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const N = 20_000;
const heap = () => { globalThis.gc?.(); return process.memoryUsage().heapUsed; };

async function variant(label, routeOf) {
  const registry = new client.Registry();
  const h = new client.Histogram({ name: 'http_server_request_duration_seconds', help: 'x', labelNames: ['method', 'route', 'status_class'], buckets: BUCKETS, registers: [registry] });
  const before = heap();
  for (let i = 0; i < N; i += 1) h.observe({ method: 'GET', route: routeOf(`ord_${randomUUID()}`), status_class: '2xx' }, Math.random() / 10);
  const t = performance.now();
  const text = await registry.metrics();
  const renderMs = performance.now() - t;
  const series = text.split('\n').filter((l) => l && !l.startsWith('#')).length;
  return { labels: label, requests: N, 'time series': series, '/metrics size': `${(text.length / 1024 / 1024).toFixed(2)} MB`, 'render ms': Math.round(renderMs), 'heap MB': +((heap() - before) / 1024 / 1024).toFixed(1) };
}
const rows = [
  await variant('A. route template', () => '/orders/:id'),
  await variant('B. raw path (order id)', (id) => `/orders/${id}`),
];
console.log('One histogram (11 buckets), 20 000 GET /orders/<id> requests, each for a different order');
console.table(rows);
