#!/usr/bin/env node
/**
 * Part 31.2–31.5 lab — the checkout path as CONTAINERS, started by Compose from compose.yaml + compose.app.yaml.
 *
 * Containers: api-gateway, order-service API + worker, inventory worker, payment worker (+ 3 migration jobs).
 * Data stores: this machine cannot pull their images (no Docker Hub), so they run on the host and the lab
 * maps the compose service names to it (labs/part-31/host-infra.sh). auth-service and product-service are
 * played by the lab (JWKS + prices) at the names `auth-service` and `product-service`.
 * Everything else is the real compose file: images, commands, secrets, read-only root fs, limits, healthchecks.
 *
 *   labs/part-31/host-infra.sh && infrastructure/docker/dev-secrets.sh && node labs/part-31/compose-lab.js
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import pg from 'pg';
import amqplib from 'amqplib';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createKafka, ensureTopics, assertExchanges, assertWorkQueue, QUEUES } from '@shopflow/messaging';
import { loadConfig as inventoryConfig } from '../../services/inventory-service/src/config.js';
import { buildContainer as buildInventory } from '../../services/inventory-service/src/container.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const DOCKER_DIR = join(ROOT, 'infrastructure/docker');
const DOCKER0 = process.env.DOCKER0 ?? '172.17.0.1';
const PROJECT = 'shopflow-lab31';
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const env = Object.fromEntries(readFileSync(join(DOCKER_DIR, '.env'), 'utf8').split('\n')
  .filter((l) => /^\w+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
const secret = (name) => readFileSync(join(DOCKER_DIR, 'secrets', name), 'utf8');

const SERVICES = ['api-gateway', 'order-service-api', 'order-service-worker', 'inventory-service-worker', 'payment-service-worker'];
const MIGRATIONS = ['order-migrate', 'inventory-migrate', 'payment-migrate'];
const BUILD = ['api-gateway', 'order-service-api', 'inventory-service-api', 'payment-service-api'];
const HOSTS = ['postgres', 'rabbitmq', 'kafka', 'redis', 'redis-ratelimit', 'auth-service', 'product-service'];

// ---- the override: data store names → the host; build on the host network (the lab's proxy)
const dir = mkdtempSync(join(tmpdir(), 'lab31-'));
const override = join(dir, 'compose.lab.yaml');
writeFileSync(override, `services:\n${[...SERVICES, ...MIGRATIONS, ...BUILD].filter((s, i, a) => a.indexOf(s) === i).map((s) => `  ${s}:
    extra_hosts: [${HOSTS.map((h) => `"${h}:host-gateway"`).join(', ')}]${BUILD.includes(s) || MIGRATIONS.includes(s) ? '\n    build: { network: host }' : ''}`).join('\n')}\n`);
const composeEnv = { ...process.env, NODE_BUILD_IMAGE: 'shopflow-lab/node:24-slim-build', NODE_RUNTIME_IMAGE: 'shopflow-lab/node:24-slim', SHOPFLOW_VERSION: 'lab31' };
const compose = (args, opts = {}) => spawnSync('docker', ['compose', '-p', PROJECT, '-f', 'compose.yaml', '-f', 'compose.app.yaml', '-f', override, ...args],
  { cwd: DOCKER_DIR, env: composeEnv, encoding: 'utf8', maxBuffer: 1 << 26, ...opts });
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed:\n${(r.stderr || r.stdout).slice(-2500)}`); return r.stdout; };
const timed = (fn) => { const t0 = Date.now(); const r = fn(); return [r, +((Date.now() - t0) / 1000).toFixed(1)]; };
const sh = (cmd) => spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
const dockerExec = (svc, args) => spawnSync('docker', ['compose', '-p', PROJECT, '-f', 'compose.yaml', '-f', 'compose.app.yaml', '-f', override, 'exec', '-T', svc, ...args], { cwd: DOCKER_DIR, env: composeEnv, encoding: 'utf8' });

// ---- host side: roles + databases, RabbitMQ user/vhost + topology, Kafka topics, the two fakes
const admin = new pg.Client({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:5432/postgres' });
await admin.connect();
const DBS = ['order', 'inventory', 'payment'];
for (const s of DBS) {
  await admin.query(`DROP DATABASE IF EXISTS ${s}_db WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS ${s}_svc`);
  await admin.query(`CREATE ROLE ${s}_svc LOGIN PASSWORD '${env[`${s.toUpperCase()}_DB_PASSWORD`]}'`);
  await admin.query(`CREATE DATABASE ${s}_db OWNER ${s}_svc`);
  await admin.query(`REVOKE CONNECT ON DATABASE ${s}_db FROM PUBLIC`);
}
const rmq = (...a) => execFileSync('rabbitmqctl', ['-q', ...a], { stdio: 'ignore' });
spawnSync('rabbitmqctl', ['-q', 'delete_vhost', 'shopflow'], { stdio: 'ignore' });
spawnSync('rabbitmqctl', ['-q', 'delete_user', 'shopflow'], { stdio: 'ignore' });
rmq('add_vhost', 'shopflow'); rmq('add_user', 'shopflow', env.RABBITMQ_PASSWORD); rmq('set_permissions', '-p', 'shopflow', 'shopflow', '.*', '.*', '.*');
const amqp = await amqplib.connect(`amqp://shopflow:${env.RABBITMQ_PASSWORD}@127.0.0.1:5672/shopflow`);
const ch = await amqp.createChannel();
await assertExchanges(ch); await assertWorkQueue(ch, QUEUES.notificationEmail);
await ch.close(); await amqp.close();
const kafkaAdmin = createKafka({ brokers: [`${DOCKER0}:29092`], clientId: PROJECT, logger: quiet }).admin();
await kafkaAdmin.connect(); await ensureTopics(kafkaAdmin, { replicationFactor: 3 }); await kafkaAdmin.disconnect();

const { publicKey, privateKey } = await generateKeyPair('ES256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'lab31', alg: 'ES256', use: 'sig' };
const auth = express().get('/.well-known/jwks.json', (req, res) => res.json({ keys: [jwk] }))
  .post('/oauth/token', (req, res) => res.json({ access_token: 'lab31-service-token', token_type: 'Bearer', expires_in: 3600 }));
const product = express().get('/internal/prices', (req, res) => res.json({
  data: String(req.query.skus).split(',').map((sku) => ({ sku, name: sku, priceMinor: 1999, currency: 'EUR' })) }));
const fakes = await Promise.all([[auth, 3001], [product, 3002]].map(([app, port]) => new Promise((r) => { const s = app.listen(port, DOCKER0, () => r(s)); })));
const token = (sub) => new SignJWT({ roles: ['customer'] }).setProtectedHeader({ alg: 'ES256', kid: 'lab31' })
  .setSubject(sub).setIssuer('http://auth-service:3001').setAudience('shopflow-api').setIssuedAt().setExpirationTime('1h').sign(privateKey);

try {
  // ---- 1. build, migrate, start, healthy
  console.log('1. Build, migrate, start (docker compose)');
  const steps = [];
  let [r, s] = timed(() => compose(['build', ...BUILD])); must(r, 'build'); steps.push({ step: `build ${BUILD.length} images (cache warm from image-lab)`, seconds: s });
  for (const m of MIGRATIONS) { [r, s] = timed(() => compose(['run', '--rm', '--no-deps', m])); must(r, m); steps.push({ step: `run ${m} (one-shot, exit 0)`, seconds: s }); }
  // stock for the lab SKU, written the way the service writes it (its own use case, from the host)
  const inv = buildInventory(inventoryConfig({ NODE_ENV: 'test', DATABASE_URL: `postgresql://inventory_svc:${env.INVENTORY_DB_PASSWORD}@127.0.0.1:5432/inventory_db`, JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks' }), { logger: quiet, jwks: {} });
  await inv.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_1', variants: [{ sku: 'MUG-BLUE' }] } });
  await inv.useCases.adjustStock({ sku: 'MUG-BLUE', delta: 10_000, reason: 'RECEIVED', actor: 'lab', context: { requestId: 'r', correlationId: 'c' } });
  await inv.pool.end();
  const t0 = Date.now();
  must(compose(['up', '-d', '--no-deps', ...SERVICES]), 'up');
  const healthyAt = {};
  while (Object.keys(healthyAt).length < SERVICES.length && Date.now() - t0 < 90_000) {
    for (const line of compose(['ps', '--format', '{{.Service}} {{.Health}}']).stdout.trim().split('\n')) {
      const [svc, health] = line.split(' ');
      if (health === 'healthy' && !healthyAt[svc]) healthyAt[svc] = +((Date.now() - t0) / 1000).toFixed(1);
    }
    await sleep(500);
  }
  for (const svc of SERVICES.filter((x) => !healthyAt[x])) console.log(`!! ${svc} not healthy:\n${compose(['logs', '--no-log-prefix', '--tail', '15', svc]).stdout}`);
  steps.push({ step: `up -d ${SERVICES.length} services → all healthy`, seconds: Math.max(...Object.values(healthyAt)) });
  console.table(steps);
  console.table(compose(['ps', '--format', '{{.Service}}\t{{.Status}}\t{{.Ports}}']).stdout.trim().split('\n').map((l) => {
    const [service, status, ports] = l.split('\t'); return { service, status, ports: ports || '—', 'healthy after s': healthyAt[service] ?? '—' };
  }));

  // ---- 2. checkouts through the published gateway port
  console.log('\n2. 40 checkouts through http://localhost:8080 (the only published port)');
  const tokens = await Promise.all(Array.from({ length: 4 }, (_, i) => token(`usr_${i}`)));
  const statuses = {};
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const res = await fetch('http://127.0.0.1:8080/api/v1/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[i % 4]}`, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 1 }], paymentToken: 'tok_ok',
        shippingAddress: { recipientName: 'Kim Lee', line1: 'Main St 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } }),
    });
    await res.arrayBuffer();
    statuses[res.status] = (statuses[res.status] ?? 0) + 1;
  }));
  const orders = new pg.Client({ connectionString: `postgresql://order_svc:${env.ORDER_DB_PASSWORD}@127.0.0.1:5432/order_db` });
  await orders.connect();
  let byStatus = [];
  for (let i = 0; i < 60; i += 1) {
    byStatus = (await orders.query('SELECT status, count(*)::int AS n FROM orders GROUP BY status ORDER BY status')).rows;
    if (byStatus.length === 1 && byStatus[0].status === 'CONFIRMED') break;
    await sleep(500);
  }
  const { rows: [enc] } = await orders.query(`SELECT count(*)::int AS sagas, count(payment_token)::int AS plain, count(payment_token_enc)::int AS encrypted FROM checkout_sagas`);
  await orders.end();
  console.log(`  HTTP: ${JSON.stringify(statuses)}   orders: ${byStatus.map((x) => `${x.status}×${x.n}`).join(', ')}   sagas: ${enc.sagas} (PSP token plaintext: ${enc.plain}, encrypted: ${enc.encrypted})`);

  // ---- 3. networking
  console.log('\n3. Networking');
  const net = [];
  const probe = (url) => sh(`curl -s -o /dev/null -m 2 -w '%{http_code}' ${url} || true`).stdout.trim() || 'refused';
  net.push({ from: 'host', to: 'localhost:8080/health/ready (published)', result: probe('http://127.0.0.1:8080/health/ready') });
  net.push({ from: 'host', to: 'localhost:3000 (order API, not published)', result: probe('http://127.0.0.1:3000/health/ready').replace(/^000$/, 'refused') });
  const orderIp = sh(`docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${PROJECT}-order-service-api-1`).stdout.trim();
  net.push({ from: 'host', to: `${orderIp}:3000 (container IP, Linux only)`, result: probe(`http://${orderIp}:3000/health/ready`).replace(/^000$/, 'refused') });
  const lookup = (svc, name) => dockerExec(svc, ['node', '-e', `require('dns').promises.lookup('${name}').then(a=>console.log(a.address),e=>console.log(e.code))`]).stdout.trim();
  net.push({ from: 'api-gateway', to: 'DNS order-service-api', result: lookup('api-gateway', 'order-service-api') });
  net.push({ from: 'api-gateway', to: 'DNS postgres (lab: extra_hosts → host)', result: lookup('api-gateway', 'postgres') });
  const edgeOnly = spawnSync('docker', ['run', '--rm', '--network', `${PROJECT}_edge`, '--entrypoint', 'node', 'shopflow/api-gateway:lab31', '-e',
    "require('dns').promises.lookup('order-service-api').then(a=>console.log(a.address),e=>console.log(e.code))"], { encoding: 'utf8' }).stdout.trim();
  net.push({ from: 'a container on `edge` only', to: 'DNS order-service-api', result: edgeOnly });
  net.push({ from: 'a container on `edge` only', to: 'DNS api-gateway', result: spawnSync('docker', ['run', '--rm', '--network', `${PROJECT}_edge`, '--entrypoint', 'node', 'shopflow/api-gateway:lab31', '-e',
    "require('dns').promises.lookup('api-gateway').then(a=>console.log(a.address),e=>console.log(e.code))"], { encoding: 'utf8' }).stdout.trim() });
  console.table(net);
  console.log(`  networks: ${sh(`docker network ls --filter name=${PROJECT} --format '{{.Name}}'`).stdout.trim().split('\n').join(', ')}`);

  // ---- 4. secrets and hardening inside order-service-api
  console.log('\n4. Secrets and hardening (order-service-api)');
  const key = secret('payment_token_key');
  const cid = `${PROJECT}-order-service-api-1`;
  const inspect = sh(`docker inspect ${cid}`).stdout;
  const inside = (cmd) => dockerExec('order-service-api', ['sh', '-c', cmd]).stdout.trim();
  console.table([
    { check: 'PAYMENT_TOKEN_KEY value in `docker inspect`', result: inspect.includes(key) ? 'VISIBLE' : 'no (only PAYMENT_TOKEN_KEY_FILE=/run/secrets/…)' },
    { check: 'PAYMENT_TOKEN_KEY value in /proc/1/environ', result: inside(`tr '\\0' '\\n' < /proc/1/environ | grep -c '${key}' || true`) === '0' ? 'no' : 'VISIBLE' },
    { check: 'database password in `docker inspect`', result: inspect.includes(env.ORDER_DB_PASSWORD) ? 'VISIBLE' : 'no' },
    { check: '/run/secrets (mount)', result: inside("grep ' /run/secrets/payment_token_key ' /proc/self/mounts | cut -d' ' -f4 | cut -d, -f1") },
    { check: 'process user', result: inside('id -un') },
    { check: 'write to /app', result: inside('touch /app/x 2>&1 | sed "s/.*: //"') },
    { check: 'write to /tmp (tmpfs)', result: inside('touch /tmp/x && echo ok') },
    { check: 'effective capabilities', result: inside("grep CapEff /proc/1/status | awk '{print $2}'") },
    { check: 'memory limit (cgroup)', result: inside('cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes') },
  ]);

  // ---- 5. stop: SIGTERM → graceful shutdown in every container
  console.log('\n5. docker compose stop');
  const [stopped, stopS] = timed(() => compose(['stop']));
  must(stopped, 'stop');
  const exits = compose(['ps', '-a', '--format', '{{.Service}}\t{{.State}}\t{{.Status}}']).stdout.trim().split('\n')
    .filter((l) => SERVICES.some((x) => l.startsWith(`${x}\t`))).map((l) => {
      const [service, state, status] = l.split('\t');
      const logs = compose(['logs', '--no-color', '--no-log-prefix', service]).stdout;
      return { service, state, status, '"shutdown complete" logged': /shutdown complete/.test(logs) ? 'yes' : 'no' };
    });
  console.log(`  all ${SERVICES.length} stopped in ${stopS} s`);
  console.table(exits);
} finally {
  compose(['down', '--volumes', '--remove-orphans']);
  for (const f of fakes) f.close();
  for (const s of DBS) { await admin.query(`DROP DATABASE IF EXISTS ${s}_db WITH (FORCE)`); await admin.query(`DROP ROLE IF EXISTS ${s}_svc`); }
  await admin.end();
  spawnSync('rabbitmqctl', ['-q', 'delete_vhost', 'shopflow'], { stdio: 'ignore' });
  spawnSync('rabbitmqctl', ['-q', 'delete_user', 'shopflow'], { stdio: 'ignore' });
  rmSync(dir, { recursive: true, force: true });
}
