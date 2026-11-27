import http from 'node:http';
import client from 'prom-client';

/**
 * Metrics for one process (Part 29.3). prom-client's default registry: one registry per process, so a
 * library (service-kit, messaging, postgres) can register its metrics without being handed a registry.
 *
 * Naming (Prometheus conventions + OpenTelemetry semantic names where one exists):
 *   unit in the name (_seconds, _bytes), counters end in _total, base units (seconds, not ms).
 * LABELS ARE A BUDGET (29.3 lab): every distinct label combination is a time series that lives in memory
 * on every scrape. Only bounded values: route TEMPLATE, status CLASS, queue name, topic — never an order id,
 * a user id, a raw URL or an error message.
 */
export const registry = client.register;

function getOrCreate(Kind, config) {
  return registry.getSingleMetric(config.name) ?? new Kind(config);
}
export const counter = (config) => getOrCreate(client.Counter, config);
export const gauge = (config) => getOrCreate(client.Gauge, config);
export const histogram = (config) => getOrCreate(client.Histogram, config);

/** Latency buckets in seconds: 5 ms … 10 s. An SLO threshold (Part 30) should be a bucket boundary. */
export const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

let started = false;
/**
 * Process-level metrics: Node.js runtime (event-loop lag, heap, GC, handles) and `shopflow_build_info`
 * — "which version runs where" (Part 28.5: before a contract step, before `--clear-plaintext`).
 */
export function initProcessMetrics({ service, version = 'dev' }) {
  if (started) return;
  started = true;
  registry.setDefaultLabels({ service });
  // event-loop delay is sampled every 20 ms: its p99 never drops below ~20 ms — read it as "20 ms + lag"
  client.collectDefaultMetrics({ eventLoopMonitoringPrecision: 20 });
  gauge({ name: 'shopflow_build_info', help: 'Always 1; the labels say which build runs', labelNames: ['version', 'node_version'] })
    .set({ version, node_version: process.version }, 1);
}

/** HTTP server duration, observed by service-kit's requestContext for every request (not probes). */
export const httpServerDuration = () => histogram({
  name: 'http_server_request_duration_seconds',
  help: 'Duration of HTTP requests handled by this process',
  labelNames: ['method', 'route', 'status_class'],
  buckets: LATENCY_BUCKETS,
});

/** pg Pool occupancy, read at scrape time. waiting > 0 for long = pool too small or queries too slow (Part 27.2). */
export function observePool(pool, name = 'default') {
  gauge({
    name: 'db_client_connections',
    help: 'Connections of a pg Pool by state',
    labelNames: ['pool', 'state'],
    collect() {
      for (const p of observePool.pools) {
        this.set({ pool: p.name, state: 'total' }, p.pool.totalCount);
        this.set({ pool: p.name, state: 'idle' }, p.pool.idleCount);
        this.set({ pool: p.name, state: 'waiting' }, p.pool.waitingCount);
      }
    },
  });
  observePool.pools.push({ pool, name });
}
observePool.pools = [];

/** GET /metrics on its own port: not behind the gateway, not in the public API, not authenticated by JWT. */
export function startMetricsServer({ port = 9464, host = '0.0.0.0' } = {}) {
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/metrics') { res.writeHead(404).end(); return; }
    try {
      const body = await registry.metrics();
      res.writeHead(200, { 'content-type': registry.contentType }).end(body);
    } catch (err) {
      res.writeHead(500).end(String(err.message));
    }
  });
  server.listen(port, host);
  server.unref();
  return server;
}
