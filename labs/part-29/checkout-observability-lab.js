#!/usr/bin/env node
/**
 * Part 29 lab — ONE checkout, seen three ways: a trace (Jaeger), metrics (Prometheus) and logs (Loki).
 *
 * The REAL processes, each started exactly as in production — `node --import @shopflow/observability/register
 * src/<api|worker>.js` — with their own database, a real RabbitMQ (apt, 3.12), Kafka (kfake) and:
 *   api-gateway (:8080) → order-service API (:3000) ─outbox→ RabbitMQ → inventory worker ─outbox→ Kafka
 *   → order worker (saga) ─outbox→ RabbitMQ → payment worker ─outbox→ Kafka → order worker → CONFIRMED
 * The lab itself plays: auth (a JWKS endpoint + customer tokens), product-service (prices; MongoDB is not
 * available here), the log shipper (children's stdout → Loki push API, as Promtail/Alloy would).
 *
 * Needs, running: PostgreSQL :5432, RabbitMQ :5672, Kafka :9092-9094, Jaeger all-in-one (OTLP :4318, API :16686),
 * Prometheus (started here, :9090), Loki (:3199).
 *   CHECKOUTS=20 node labs/part-29/checkout-observability-lab.js
 */
import pg from 'pg';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import amqplib from 'amqplib';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createKafka, ensureTopics, assertExchanges, assertWorkQueue, QUEUES } from '@shopflow/messaging';
import { migrate as migrateOrder } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { migrate as migrateInventory } from '../../services/inventory-service/src/adapters/persistence/migrate.js';
import { migrate as migratePayment } from '../../services/payment-service/src/adapters/persistence/migrate.js';
import { loadConfig as inventoryConfig } from '../../services/inventory-service/src/config.js';
import { buildContainer as buildInventory } from '../../services/inventory-service/src/container.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const JAEGER = process.env.JAEGER_URL ?? 'http://127.0.0.1:16686';
const OTLP = process.env.OTLP_URL ?? 'http://127.0.0.1:4318';
const LOKI = process.env.LOKI_URL ?? 'http://127.0.0.1:3199';
const PROM_BIN = process.env.PROMETHEUS_BIN ?? '/tmp/claude-0/obs/prometheus-3.1.0.linux-amd64/prometheus';
const KAFKA_BROKERS = process.env.KAFKA_BROKERS ?? '127.0.0.1:9092,127.0.0.1:9093,127.0.0.1:9094';
const N = Number(process.env.CHECKOUTS ?? 20);
const RUN = `lab29_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const ISSUER = 'https://auth.shopflow.lab';
const AUDIENCE = 'shopflow-api';
const dbUrl = (svc) => ADMIN_URL.replace(/\/[^/]*$/, `/${RUN}_${svc}`);
const children = [];
process.on('exit', () => { for (const c of children) c.kill('SIGKILL'); });   // never leave services running
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();

// ---------------------------------------------------------------- databases, brokers, fakes
for (const svc of ['order', 'inventory', 'payment']) await admin.query(`CREATE DATABASE ${RUN}_${svc}`);
await migrateOrder(dbUrl('order'), quiet);
await migrateInventory(dbUrl('inventory'), quiet);
await migratePayment(dbUrl('payment'), quiet);
const inv = buildInventory(inventoryConfig({ NODE_ENV: 'test', DATABASE_URL: dbUrl('inventory'), JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks' }), { logger: quiet, jwks: {} });
await inv.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_1', variants: [{ sku: 'MUG-BLUE' }] } });
await inv.useCases.adjustStock({ sku: 'MUG-BLUE', delta: 10_000, reason: 'RECEIVED', actor: 'lab', context: { requestId: 'r', correlationId: 'c' } });
await inv.pool.end();

const amqp = await amqplib.connect('amqp://localhost');
const ch = await amqp.createChannel();
await assertExchanges(ch);
await assertWorkQueue(ch, QUEUES.notificationEmail);            // notification-service is not part of this lab
const kafkaAdmin = createKafka({ brokers: KAFKA_BROKERS.split(','), clientId: 'lab29', logger: quiet }).admin();
await kafkaAdmin.connect();
await ensureTopics(kafkaAdmin, { replicationFactor: 3 });
await kafkaAdmin.disconnect();

const { publicKey, privateKey } = await generateKeyPair('ES256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'lab-key', alg: 'ES256', use: 'sig' };
const fake = express();
fake.get('/.well-known/jwks.json', (req, res) => res.json({ keys: [jwk] }));
fake.get('/internal/prices', (req, res) => res.json({ data: String(req.query.skus).split(',').map((sku) => ({ sku, name: sku, priceMinor: 1999, currency: 'EUR' })) }));
const fakeServer = await new Promise((r) => { const s = fake.listen(3901, '127.0.0.1', () => r(s)); });
const token = (sub) => new SignJWT({ roles: ['customer'] }).setProtectedHeader({ alg: 'ES256', kid: 'lab-key' })
  .setSubject(sub).setIssuer(ISSUER).setAudience(AUDIENCE).setIssuedAt().setExpirationTime('15m').sign(privateKey);

// ---------------------------------------------------------------- log shipping: stdout → Loki
const pending = [];
let shipped = 0;
function ship(service, line) {
  let level = 'info';
  try { level = JSON.parse(line).level ?? 'info'; } catch { /* not JSON */ }
  pending.push({ service, level, ts: `${BigInt(Date.now()) * 1_000_000n}`, line });
}
async function flushLogs() {
  if (!pending.length) return;
  const batch = pending.splice(0);
  const streams = new Map();
  for (const l of batch) {
    const k = `${l.service}|${l.level}`;
    if (!streams.has(k)) streams.set(k, { stream: { service: l.service, level: l.level, env: 'lab' }, values: [] });
    streams.get(k).values.push([l.ts, l.line]);
  }
  const res = await fetch(`${LOKI}/loki/api/v1/push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ streams: [...streams.values()] }) });
  if (!res.ok) console.error('loki push', res.status, await res.text());
  shipped += batch.length;
}
const shipper = setInterval(() => { flushLogs().catch(() => {}); }, 500);

// ---------------------------------------------------------------- the real processes
const PAYMENT_TOKEN_KEY = randomBytes(32).toString('base64');
const common = {
  NODE_ENV: 'development', LOG_LEVEL: 'info', SHUTDOWN_DRAIN_MS: '0', PATH: process.env.PATH,
  OTEL_EXPORTER_OTLP_ENDPOINT: OTLP, JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, JWKS_URL: 'http://127.0.0.1:3901/.well-known/jwks.json',
  RABBITMQ_URL: 'amqp://localhost', KAFKA_BROKERS, SERVICE_VERSION: '0.29.0',
};
const procs = [
  { name: 'api-gateway', file: 'services/api-gateway/src/api.js', metrics: 9464, env: {
    PORT: '8080', OTEL_TRUST_INCOMING_TRACEPARENT: 'false', ORDER_SERVICE_URL: 'http://127.0.0.1:3000',
    AUTH_SERVICE_URL: 'http://127.0.0.1:3999', PRODUCT_SERVICE_URL: 'http://127.0.0.1:3999', SEARCH_SERVICE_URL: 'http://127.0.0.1:3999',
    INVENTORY_SERVICE_URL: 'http://127.0.0.1:3999', PAYMENT_SERVICE_URL: 'http://127.0.0.1:3999', TRUST_PROXY_HOPS: '0' } },
  { name: 'order-service', file: 'services/order-service/src/api.js', metrics: 9465, env: { PORT: '3000', DATABASE_URL: dbUrl('order'), PRODUCT_SERVICE_URL: 'http://127.0.0.1:3901', PAYMENT_TOKEN_KEY } },
  { name: 'order-service-worker', svc: 'order-service', file: 'services/order-service/src/worker.js', metrics: 9466, env: { WORKER_HEALTH_PORT: '3910', DATABASE_URL: dbUrl('order'), PRODUCT_SERVICE_URL: 'http://127.0.0.1:3901', PAYMENT_TOKEN_KEY } },
  { name: 'inventory-service-worker', svc: 'inventory-service', file: 'services/inventory-service/src/worker.js', metrics: 9467, env: { WORKER_HEALTH_PORT: '3911', DATABASE_URL: dbUrl('inventory') } },
  { name: 'payment-service-worker', svc: 'payment-service', file: 'services/payment-service/src/worker.js', metrics: 9468, env: { WORKER_HEALTH_PORT: '3912', DATABASE_URL: dbUrl('payment') } },
];
for (const p of procs) {
  const child = spawn(process.execPath, ['--import', '@shopflow/observability/register', p.file], {
    cwd: ROOT, env: { ...common, ...p.env, OTEL_SERVICE_NAME: p.svc ?? p.name, METRICS_PORT: String(p.metrics) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { ship(p.name, buf.slice(0, i)); buf = buf.slice(i + 1); } });
  child.stderr.on('data', (d) => process.stderr.write(`[${p.name}] ${d}`));
  children.push(child);
}

// Prometheus, scraping every process every second
const promDir = `/tmp/claude-0/obs/${RUN}-prom`;
mkdirSync(promDir, { recursive: true });
writeFileSync(`${promDir}/prometheus.yml`, `global: { scrape_interval: 1s, evaluation_interval: 1s }
rule_files: [${ROOT}infrastructure/observability/alerts.yml]
scrape_configs:
  - job_name: shopflow
    static_configs: [{ targets: [${procs.map((p) => `'127.0.0.1:${p.metrics}'`).join(', ')}] }]
  - job_name: rabbitmq
    metrics_path: /metrics/detailed
    params: { family: [queue_coarse_metrics] }
    static_configs: [{ targets: ['127.0.0.1:15692'] }]
`);
const prom = spawn(PROM_BIN, [`--config.file=${promDir}/prometheus.yml`, `--storage.tsdb.path=${promDir}/data`, '--web.listen-address=127.0.0.1:9090', '--log.level=warn'], { stdio: 'ignore' });
children.push(prom);

async function waitHttp(url, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if ((await fetch(url)).ok) return true; } catch { /* not yet */ } await sleep(300); }
  throw new Error(`not ready: ${url}`);
}
await Promise.all([waitHttp('http://127.0.0.1:8080/health/ready'), waitHttp('http://127.0.0.1:3000/health/ready'),
  waitHttp('http://127.0.0.1:3910/health/ready'), waitHttp('http://127.0.0.1:3911/health/ready'), waitHttp('http://127.0.0.1:3912/health/ready'),
  waitHttp('http://127.0.0.1:9090/-/ready')]);
await sleep(3_000);                                                    // consumer groups join

// ---------------------------------------------------------------- checkouts through the gateway
const placed = [];
const t0 = Date.now();
for (let i = 0; i < N; i += 1) {
  const res = await fetch('http://127.0.0.1:8080/api/v1/orders', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: `Bearer ${await token(`usr_${i % 5}`)}`, 'idempotency-key': randomUUID(),
      // a client trying to choose our trace (and force sampling): the edge must ignore it
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    },
    body: JSON.stringify({ currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 1 }], paymentToken: i % 10 === 9 ? 'tok_declined' : 'tok_ok',
      shippingAddress: { recipientName: 'Kim Lee', line1: 'Main St 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } }),
  });
  const body = await res.json();
  placed.push({ status: res.status, orderId: body.orderId ?? body.id, requestId: res.headers.get('x-request-id') });
}
const orderDb = new pg.Client({ connectionString: dbUrl('order') });
await orderDb.connect();
const settled = async () => (await orderDb.query("SELECT count(*)::int AS n FROM orders WHERE status IN ('CONFIRMED','CANCELLED')")).rows[0].n;
const deadline = Date.now() + 60_000;
while (Date.now() < deadline && (await settled()) < N) await sleep(250);
const { rows: statuses } = await orderDb.query('SELECT status, count(*)::int AS n FROM orders GROUP BY status ORDER BY status');
const settledMs = Date.now() - t0;
await sleep(4_000);                                                    // span batches flushed, a few scrapes done
await flushLogs();
await sleep(3_000);                                                    // Loki ingests

// ---------------------------------------------------------------- 1. the trace
const traces = await (await fetch(`${JAEGER}/api/traces?service=api-gateway&limit=${N * 3}&start=${t0 * 1000}&end=${Date.now() * 1000}`)).json();
const all = traces.data ?? [];
// a CONFIRMED checkout (its trace reaches inventory's CommitReservation), not the first one (cold JWKS cache)
const confirmed = all.filter((t) => t.spans.some((s) => s.operationName === 'process inventory-service.commit'));
const sample = confirmed[Math.floor(confirmed.length / 2)];
let tree = [];
let summary = {};
if (sample) {
  const byId = new Map(sample.spans.map((s) => [s.spanID, s]));
  const parentOf = (s) => s.references.find((r) => r.refType === 'CHILD_OF')?.spanID;
  const kids = new Map();
  for (const s of sample.spans) { const p = parentOf(s); if (!kids.has(p)) kids.set(p, []); kids.get(p).push(s); }
  const start = Math.min(...sample.spans.map((s) => s.startTime));
  const isDb = (s) => s.operationName.startsWith('pg.');
  const dbUnder = (s) => (kids.get(s.spanID) ?? []).filter((k) => k.operationName.startsWith('pg.query')).length;
  const walk = (s, depth) => {
    if (!isDb(s)) {
      tree.push({ 'ms from start': +((s.startTime - start) / 1000).toFixed(1), 'ms': +(s.duration / 1000).toFixed(1),
        service: sample.processes[s.processID].serviceName, span: `${'  '.repeat(depth)}${s.operationName.slice(0, 58)}`,
        'SQL queries': dbUnder(s) || '' });
    }
    for (const k of (kids.get(s.spanID) ?? []).sort((a, b) => a.startTime - b.startTime)) walk(k, isDb(s) ? depth : depth + 1);
  };
  for (const r of sample.spans.filter((s) => !parentOf(s) || !byId.has(parentOf(s)))) walk(r, 0);
  const creates = sample.spans.filter((s) => s.operationName.startsWith('create '));
  const gaps = creates.map((c) => {
    const p = sample.spans.find((s) => parentOf(s) === c.spanID && s.operationName.startsWith('process '));
    return p ? (p.startTime - (c.startTime + c.duration)) / 1000 : null;
  }).filter((x) => x !== null);
  summary = {
    traceID: sample.traceID, spans: sample.spans.length,
    'db query spans': sample.spans.filter(isDb).length,
    services: [...new Set(sample.spans.map((s) => sample.processes[s.processID].serviceName))].join(', '),
    'message hops': gaps.length, 'outbox + broker wait per hop, ms': gaps.map((g) => Math.round(g)).join(' / '),
    'trace length ms': Math.round((Math.max(...sample.spans.map((s) => s.startTime + s.duration)) - start) / 1000),
    'client traceparent ignored': sample.traceID !== '0af7651916cd43dd8448eb211c80319c',
  };
}
// ---- where does the time go? the same numbers over ALL confirmed checkouts (trace-derived)
const pctl = (xs, p) => { const a = [...xs].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))]; };
const parts = new Map();
const add = (k, v) => { if (!parts.has(k)) parts.set(k, []); parts.get(k).push(v); };
for (const t of confirmed) {
  const parentOf = (s) => s.references.find((r) => r.refType === 'CHILD_OF')?.spanID;
  const edge = t.spans.find((s) => !parentOf(s) && t.processes[s.processID].serviceName === 'api-gateway');
  if (!edge) continue;
  add('1. edge request (gateway, what the customer waits for)', edge.duration / 1000);
  const api = t.spans.find((s) => s.operationName === 'POST /orders');
  if (api) add('2. order-service POST /orders', api.duration / 1000);
  const price = t.spans.find((s) => t.processes[s.processID].serviceName === 'order-service' && /^GET/.test(s.operationName) && s.tags.some((g) => String(g.value).includes('/internal/prices')));
  if (price) add('3. price lookup (fetch → product-service)', price.duration / 1000);
  for (const c of t.spans.filter((s) => s.operationName.startsWith('create '))) {
    const p = t.spans.find((s) => parentOf(s) === c.spanID && s.operationName.startsWith('process '));
    if (!p) continue;
    add(`wait in outbox+broker → ${p.operationName.slice(8)}`, (p.startTime - (c.startTime + c.duration)) / 1000);
    add(`handle ${p.operationName.slice(8)}`, p.duration / 1000);
  }
  add('9. whole checkout: request → last span (CONFIRMED)', (Math.max(...t.spans.map((s) => s.startTime + s.duration)) - edge.startTime) / 1000);
}
const breakdown = [...parts.entries()].sort(([a], [b]) => a.localeCompare(b))
  .map(([part, xs]) => ({ part, n: xs.length, 'p50 ms': Math.round(pctl(xs, 0.5)), 'max ms': Math.round(Math.max(...xs)) }));
const fullTraces = all.filter((t) => new Set(t.spans.map((s) => t.processes[s.processID].serviceName)).size >= 4).length;

// ---------------------------------------------------------------- 2. metrics (PromQL)
async function promql(q) {
  const r = await (await fetch(`http://127.0.0.1:9090/api/v1/query?query=${encodeURIComponent(q)}`)).json();
  return r.data?.result ?? [];
}
const metrics = [];
const addQ = async (label, q, fmt = (v) => v) => {
  const res = await promql(q);
  if (!res.length) metrics.push({ question: label, PromQL: q, answer: '(no data)' });
  for (const r of res.slice(0, 6)) {
    const lbl = Object.entries(r.metric).filter(([k]) => !['__name__', 'job', 'instance'].includes(k)).map(([k, v]) => `${k}=${v}`).join(' ');
    metrics.push({ question: label, PromQL: q, answer: `${lbl ? `${lbl}: ` : ''}${fmt(Number(r.value[1]))}` });
  }
};
await addQ('checkout p99 at the edge (s)', 'histogram_quantile(0.99, sum by (le) (rate(gateway_request_duration_seconds_bucket{route="orders.checkout"}[1m])))', (v) => v.toFixed(3));
// counters since process start: the processes live exactly as long as the lab (production: rate()/increase())
await addQ('checkouts at the edge, by status class', 'sum by (status_class) (gateway_request_duration_seconds_count{route="orders.checkout"})', (v) => Math.round(v));
await addQ('order-service p99 by route (s)', 'histogram_quantile(0.99, sum by (le, route) (rate(http_server_request_duration_seconds_bucket{service="order-service"}[1m])))', (v) => v.toFixed(3));
await addQ('messages handled, by destination and outcome', 'sum by (destination, outcome) (messaging_process_messages_total)', (v) => Math.round(v));
await addQ('outbox: oldest unpublished row, max during the run (s)', 'max by (outbox) (max_over_time(outbox_oldest_pending_age_seconds[2m]))', (v) => v.toFixed(2));
await addQ('outbox rows published', 'sum by (outbox) (outbox_published_messages_total{outcome="ok"})', (v) => Math.round(v));
await addQ('db transactions p99 (s)', 'histogram_quantile(0.99, sum by (le, service) (rate(db_transaction_duration_seconds_bucket[1m])))', (v) => v.toFixed(3));
await addQ('db pool: waiting clients (max)', 'max by (service) (max_over_time(db_client_connections{state="waiting"}[2m]))', (v) => v);
await addQ('event loop lag p99 (s)', 'max by (service) (nodejs_eventloop_lag_p99_seconds)', (v) => v.toFixed(4));
await addQ('which version runs', 'count by (service, version) (shopflow_build_info)', (v) => v);
await addQ('sagas still running', 'sum(checkout_sagas_running) or vector(0)', (v) => v);
await addQ('RabbitMQ: messages ready, per queue (broker side)', 'sum by (queue) (rabbitmq_detailed_queue_messages_ready) > 0 or vector(0)', (v) => v);
const series = { n: (await promql('count({job="shopflow"})'))[0]?.value[1] };
const alerts = (await (await fetch('http://127.0.0.1:9090/api/v1/rules')).json()).data?.groups?.flatMap((g) => g.rules.map((r) => `${r.name}:${r.state}`)) ?? [];

// ---------------------------------------------------------------- 3. logs (LogQL) for that trace
const logq = async (q) => (await (await fetch(`${LOKI}/loki/api/v1/query_range?query=${encodeURIComponent(q)}&limit=1000&start=${(Date.now() - 3_600_000) * 1e6}&end=${Date.now() * 1e6}`)).json()).data?.result ?? [];
const traceLogs = summary.traceID ? await logq(`{env="lab"} | json | trace_id="${summary.traceID}"`) : [];
const logLines = traceLogs.flatMap((s) => s.values.map(([ts, line]) => ({ ts: Number(BigInt(ts) / 1_000_000n), service: s.stream.service, line: JSON.parse(line) })))
  .sort((a, b) => a.ts - b.ts)
  .map((l) => ({ service: l.service, level: l.line.level, msg: l.line.msg, route: l.line.route ?? l.line.queue ?? '', status: l.line.status ?? '' }));
const errorsByService = (await logq('sum by (service) (count_over_time({env="lab", level=~"warn|error"}[10m]))'));

// ---------------------------------------------------------------- report
console.log(`${N} checkouts through the gateway → ${statuses.map((s) => `${s.n} ${s.status}`).join(', ')} in ${settledMs} ms; ${shipped} log lines shipped`);
console.log(`\n1. TRACE — gateway traces that reach all 4 services: ${fullTraces} of ${all.length} (${confirmed.length} reach CommitReservation)`);
console.table([summary]);
console.table(tree);
console.log(`over all ${confirmed.length} confirmed checkouts:`);
console.table(breakdown);
console.log('\n2. METRICS — Prometheus (1 s scrape) over the run');
console.table(metrics.map(({ question, answer }) => ({ question, answer })));
console.log(`series scraped from the 5 ShopFlow processes: ${series.n}; alert rules: ${alerts.join(', ')}`);
console.log(`\n3. LOGS — Loki: every line of that trace (LogQL: {env="lab"} | json | trace_id="${summary.traceID}")`);
console.table(logLines);
console.log('warn/error lines per service, 10 min:', errorsByService.map((r) => `${r.metric.service}=${r.value[1]}`).join(', ') || 'none');

// ---------------------------------------------------------------- cleanup
clearInterval(shipper);
for (const c of children) c.kill('SIGTERM');
await sleep(2_000);
fakeServer.close();
await orderDb.end();
await ch.close(); await amqp.close();
for (const svc of ['order', 'inventory', 'payment']) await admin.query(`DROP DATABASE IF EXISTS ${RUN}_${svc} WITH (FORCE)`);
await admin.end();
rmSync(promDir, { recursive: true, force: true });
void execFileSync;
process.exit(0);
