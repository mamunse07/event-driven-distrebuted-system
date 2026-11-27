/**
 * Lab support (Part 30, extracted from labs/part-29/checkout-observability-lab.js): the checkout path as REAL
 * processes — api-gateway, order-service API + worker, inventory worker, payment worker — each started like in
 * production (`node --import @shopflow/observability/register src/…`), with its own database, RabbitMQ, Kafka,
 * and a Prometheus that scrapes them every second with the rule files you pass.
 * The lab plays auth (JWKS + tokens) and product-service (prices, with a switch to make it fail).
 *
 *   const stack = await startStack({ run: 'lab30', ruleFiles: [...] });
 *   await stack.checkout();  stack.kill('payment-service-worker');  await stack.restart('payment-service-worker');
 *   await stack.promql('…');  await stack.alerts();  await stack.stop();
 */
import pg from 'pg';
import { spawn } from 'node:child_process';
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
const KAFKA_BROKERS = process.env.KAFKA_BROKERS ?? '127.0.0.1:9092,127.0.0.1:9093,127.0.0.1:9094';
const PROM_BIN = process.env.PROMETHEUS_BIN ?? 'prometheus';   // Part 38: from PATH unless PROMETHEUS_BIN says otherwise
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const ISSUER = 'https://auth.shopflow.lab';
const AUDIENCE = 'shopflow-api';

/**
 * Part 38 additions: `env` — extra environment per process name (e.g. { 'payment-service-worker': { PSP_FAKE_LATENCY_MS: '6000' } });
 * restart(name, env) — the same, for one restart; signal(name, 'SIGSTOP' | 'SIGCONT') — freeze a process without killing it.
 */
export async function startStack({ run, ruleFiles = [], otlp = process.env.OTLP_URL, onLog = () => {}, env: envByProcess = {} }) {
  const dbUrl = (svc) => ADMIN_URL.replace(/\/[^/]*$/, `/${run}_${svc}`);
  const children = new Map();
  const extra = [];
  process.on('exit', () => { for (const c of [...children.values(), ...extra]) c.kill('SIGKILL'); });
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();

  for (const svc of ['order', 'inventory', 'payment']) await admin.query(`CREATE DATABASE ${run}_${svc}`);
  await migrateOrder(dbUrl('order'), quiet);
  await migrateInventory(dbUrl('inventory'), quiet);
  await migratePayment(dbUrl('payment'), quiet);
  const inv = buildInventory(inventoryConfig({ NODE_ENV: 'test', DATABASE_URL: dbUrl('inventory'), JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks' }), { logger: quiet, jwks: {} });
  await inv.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_1', variants: [{ sku: 'MUG-BLUE' }] } });
  await inv.useCases.adjustStock({ sku: 'MUG-BLUE', delta: 1_000_000, reason: 'RECEIVED', actor: 'lab', context: { requestId: 'r', correlationId: 'c' } });
  await inv.pool.end();
  await admin.end();             // Part 38: not held open — a database-outage drill would crash it

  const amqp = await amqplib.connect('amqp://localhost');
  amqp.on('error', () => {});      // Part 38: the RabbitMQ drill stops the broker under this connection
  const ch = await amqp.createChannel();
  ch.on('error', () => {});
  await assertExchanges(ch);
  await assertWorkQueue(ch, QUEUES.notificationEmail);
  const kafkaAdmin = createKafka({ brokers: KAFKA_BROKERS.split(','), clientId: run, logger: quiet }).admin();
  await kafkaAdmin.connect();
  await ensureTopics(kafkaAdmin, { replicationFactor: 3 });
  await kafkaAdmin.disconnect();

  // auth + product-service fakes; `fault` makes product-service answer 500 (a sync dependency failing)
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'lab-key', alg: 'ES256', use: 'sig' };
  const faults = { product: false };
  const fake = express();
  fake.get('/.well-known/jwks.json', (req, res) => res.json({ keys: [jwk] }));
  fake.get('/internal/prices', (req, res) => {
    if (faults.product) { res.status(500).json({ title: 'lab fault' }); return; }
    res.json({ data: String(req.query.skus).split(',').map((sku) => ({ sku, name: sku, priceMinor: 1999, currency: 'EUR' })) });
  });
  const fakeServer = await new Promise((r) => { const s = fake.listen(3901, '127.0.0.1', () => r(s)); });
  const token = (sub) => new SignJWT({ roles: ['customer'] }).setProtectedHeader({ alg: 'ES256', kid: 'lab-key' })
    .setSubject(sub).setIssuer(ISSUER).setAudience(AUDIENCE).setIssuedAt().setExpirationTime('1h').sign(privateKey);

  const PAYMENT_TOKEN_KEY = randomBytes(32).toString('base64');
  const common = {
    NODE_ENV: 'development', LOG_LEVEL: 'info', SHUTDOWN_DRAIN_MS: '0', PATH: process.env.PATH,
    JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, JWKS_URL: 'http://127.0.0.1:3901/.well-known/jwks.json',
    RABBITMQ_URL: 'amqp://localhost', KAFKA_BROKERS, SERVICE_VERSION: '0.30.0',
    ...(otlp ? { OTEL_EXPORTER_OTLP_ENDPOINT: otlp } : {}),
  };
  const specs = {
    'api-gateway': { file: 'services/api-gateway/src/api.js', metrics: 9464, ready: 'http://127.0.0.1:8080/health/ready', env: {
      PORT: '8080', OTEL_TRUST_INCOMING_TRACEPARENT: 'false', ORDER_SERVICE_URL: 'http://127.0.0.1:3000', TRUST_PROXY_HOPS: '0',
      AUTH_SERVICE_URL: 'http://127.0.0.1:3999', PRODUCT_SERVICE_URL: 'http://127.0.0.1:3999', SEARCH_SERVICE_URL: 'http://127.0.0.1:3999',
      INVENTORY_SERVICE_URL: 'http://127.0.0.1:3999', PAYMENT_SERVICE_URL: 'http://127.0.0.1:3999' } },
    'order-service': { file: 'services/order-service/src/api.js', metrics: 9465, ready: 'http://127.0.0.1:3000/health/ready', env: { PORT: '3000', DATABASE_URL: dbUrl('order'), PRODUCT_SERVICE_URL: 'http://127.0.0.1:3901', PAYMENT_TOKEN_KEY } },
    'order-service-worker': { svc: 'order-service', file: 'services/order-service/src/worker.js', metrics: 9466, ready: 'http://127.0.0.1:3910/health/ready', env: { WORKER_HEALTH_PORT: '3910', DATABASE_URL: dbUrl('order'), PRODUCT_SERVICE_URL: 'http://127.0.0.1:3901', PAYMENT_TOKEN_KEY } },
    'inventory-service-worker': { svc: 'inventory-service', file: 'services/inventory-service/src/worker.js', metrics: 9467, ready: 'http://127.0.0.1:3911/health/ready', env: { WORKER_HEALTH_PORT: '3911', DATABASE_URL: dbUrl('inventory') } },
    'payment-service-worker': { svc: 'payment-service', file: 'services/payment-service/src/worker.js', metrics: 9468, ready: 'http://127.0.0.1:3912/health/ready', env: { WORKER_HEALTH_PORT: '3912', DATABASE_URL: dbUrl('payment') } },
  };
  async function waitHttp(url, ms = 30_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if ((await fetch(url)).ok) return; } catch { /* not yet */ } await sleep(250); }
    throw new Error(`not ready: ${url}`);
  }
  function startProc(name, extraEnv = {}) {
    const p = specs[name];
    const child = spawn(process.execPath, ['--import', '@shopflow/observability/register', p.file], {
      cwd: ROOT, env: { ...common, ...p.env, ...(envByProcess[name] ?? {}), ...extraEnv, OTEL_SERVICE_NAME: p.svc ?? name, METRICS_PORT: String(p.metrics) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLog(name, buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => process.stderr.write(`[${name}] ${d}`));
    children.set(name, child);
    return child;
  }
  for (const name of Object.keys(specs)) startProc(name);

  const promDir = `/tmp/claude-0/obs/${run}-prom`;
  mkdirSync(promDir, { recursive: true });
  writeFileSync(`${promDir}/prometheus.yml`, `global: { scrape_interval: 1s, evaluation_interval: 1s }
rule_files: [${ruleFiles.map((f) => `'${f}'`).join(', ')}]
scrape_configs:
  - job_name: shopflow
    static_configs: [{ targets: [${Object.values(specs).map((p) => `'127.0.0.1:${p.metrics}'`).join(', ')}] }]
  - job_name: rabbitmq
    metrics_path: /metrics/detailed
    params: { family: [queue_coarse_metrics, queue_consumer_count] }
    static_configs: [{ targets: ['127.0.0.1:15692'] }]
`);
  const prom = spawn(PROM_BIN, [`--config.file=${promDir}/prometheus.yml`, `--storage.tsdb.path=${promDir}/data`, '--web.listen-address=127.0.0.1:9090', '--log.level=warn'], { stdio: 'ignore' });
  extra.push(prom);
  await Promise.all([...Object.values(specs).map((p) => waitHttp(p.ready)), waitHttp('http://127.0.0.1:9090/-/ready')]);
  await sleep(3_000);                                                  // consumer groups join

  const tokens = await Promise.all(Array.from({ length: 20 }, (_, i) => token(`usr_${i}`)));
  let n = 0;
  return {
    faults,
    dbUrl,
    /** one checkout through the gateway; resolves with the HTTP status */
    async checkout() {
      n += 1;
      try {
        const res = await fetch('http://127.0.0.1:8080/api/v1/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[n % tokens.length]}`, 'idempotency-key': randomUUID() },
          body: JSON.stringify({ currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 1 }], paymentToken: 'tok_ok',
            shippingAddress: { recipientName: 'Kim Lee', line1: 'Main St 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } }),
        });
        await res.arrayBuffer();
        return res.status;
      } catch { return 0; }
    },
    kill(name, signal = 'SIGKILL') { children.get(name)?.kill(signal); children.delete(name); },
    async restart(name, extraEnv = {}) { startProc(name, extraEnv); await waitHttp(specs[name].ready); },
    signal(name, sig) { children.get(name)?.kill(sig); },
    pid: (name) => children.get(name)?.pid,
    names: Object.keys(specs),
    /** a checkout with a caller-chosen Idempotency-Key and customer (Part 38.6: double submits) */
    async checkoutWith({ key, customer = 0 }) {
      try {
        const res = await fetch('http://127.0.0.1:8080/api/v1/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[customer % tokens.length]}`, 'idempotency-key': key },
          body: JSON.stringify({ currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 1 }], paymentToken: 'tok_ok',
            shippingAddress: { recipientName: 'Kim Lee', line1: 'Main St 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } }),
        });
        return { status: res.status, body: await res.json().catch(() => null) };
      } catch { return { status: 0 }; }
    },
    async promql(q) {
      const r = await (await fetch(`http://127.0.0.1:9090/api/v1/query?query=${encodeURIComponent(q)}`)).json();
      return r.data?.result ?? [];
    },
    async alerts() { return (await (await fetch('http://127.0.0.1:9090/api/v1/alerts')).json()).data?.alerts ?? []; },
    async stop() {
      for (const c of [...children.values(), ...extra]) c.kill('SIGTERM');
      await sleep(1_500);
      fakeServer.close();
      await ch.close().catch(() => {}); await amqp.close().catch(() => {});   // a RabbitMQ drill may have closed them
      const drop = new pg.Client({ connectionString: ADMIN_URL });
      await drop.connect();
      for (const svc of ['order', 'inventory', 'payment']) await drop.query(`DROP DATABASE IF EXISTS ${run}_${svc} WITH (FORCE)`);
      await drop.end();
      rmSync(promDir, { recursive: true, force: true });
    },
  };
}
