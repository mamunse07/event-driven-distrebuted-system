/**
 * Lab support (Part 32): ShopFlow's checkout path on the lab's single-node k3s (`k3s server --docker`).
 *
 * The data stores run on the HOST (this machine cannot pull their images); the lab overlay maps the in-cluster
 * Services postgres / rabbitmq / kafka / redis to the docker0 address. This module prepares that side:
 * databases + roles, the RabbitMQ vhost and topology, the Kafka topics, stock for the lab SKU, and the two fakes
 * (auth-service's JWKS + token endpoint, product-service's prices) on 172.17.0.1:3001/3002.
 *
 *   const lab = await prepareHost();  …  kubectl(['apply', …]);  await lab.checkout();  await lab.cleanup();
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

export const ROOT = new URL('../../', import.meta.url).pathname;
export const DOCKER0 = process.env.DOCKER0 ?? '172.17.0.1';
export const INGRESS = process.env.INGRESS_URL ?? 'http://192.0.2.2';          // Traefik (k3s servicelb) on the node
export const LAB_OVERLAY = join(ROOT, 'infrastructure/k8s/overlays/lab');
const KUBECONFIG = process.env.KUBECONFIG ?? '/etc/rancher/k3s/k3s.yaml';
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };

export function kubectl(args, { input, allowFail = false } = {}) {
  const r = spawnSync('kubectl', args, { encoding: 'utf8', input, env: { ...process.env, KUBECONFIG }, maxBuffer: 1 << 26 });
  if (r.status !== 0 && !allowFail) throw new Error(`kubectl ${args.join(' ')}\n${r.stderr}`);
  return allowFail ? { out: r.stdout.trim(), err: r.stderr.trim(), code: r.status } : r.stdout.trim();
}
export const kjson = (args) => JSON.parse(kubectl([...args, '-o', 'json']));
export const timed = async (fn) => { const t0 = Date.now(); const r = await fn(); return [r, +((Date.now() - t0) / 1000).toFixed(1)]; };

/** kubectl kustomize <overlay> | kubectl apply -f - */
export function applyOverlay(dir = LAB_OVERLAY, extraArgs = []) {
  const yaml = kubectl(['kustomize', dir]);
  return kubectl(['apply', '-f', '-', ...extraArgs], { input: yaml });
}

const env = () => Object.fromEntries(readFileSync(join(ROOT, 'infrastructure/docker/.env'), 'utf8').split('\n')
  .filter((l) => /^\w+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));

export async function prepareHost({ dbs = ['order', 'inventory', 'payment'], productFault = () => false, customers = 8 } = {}) {
  const e = env();
  const ADMIN = 'postgresql://postgres:postgres@127.0.0.1:5432/postgres';
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const s of dbs) {
    await admin.query(`DROP DATABASE IF EXISTS ${s}_db WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${s}_svc`);
    await admin.query(`CREATE ROLE ${s}_svc LOGIN PASSWORD '${e[`${s.toUpperCase()}_DB_PASSWORD`]}'`);
    await admin.query(`CREATE DATABASE ${s}_db OWNER ${s}_svc`);
    await admin.query(`REVOKE CONNECT ON DATABASE ${s}_db FROM PUBLIC`);
  }
  const rmq = (...a) => spawnSync('rabbitmqctl', ['-q', ...a], { stdio: 'ignore' });
  rmq('delete_vhost', 'shopflow'); rmq('delete_user', 'shopflow');
  rmq('add_vhost', 'shopflow'); rmq('add_user', 'shopflow', e.RABBITMQ_PASSWORD); rmq('set_permissions', '-p', 'shopflow', 'shopflow', '.*', '.*', '.*');
  const amqp = await amqplib.connect(`amqp://shopflow:${e.RABBITMQ_PASSWORD}@127.0.0.1:5672/shopflow`);
  const ch = await amqp.createChannel();
  await admin.end();                       // labs may stop PostgreSQL; cleanup() opens its own connection
  await assertExchanges(ch); await assertWorkQueue(ch, QUEUES.notificationEmail);
  await ch.close(); await amqp.close();
  const kafkaAdmin = createKafka({ brokers: [`${DOCKER0}:29092`], clientId: 'lab32', logger: quiet }).admin();
  await kafkaAdmin.connect(); await ensureTopics(kafkaAdmin, { replicationFactor: 3 }); await kafkaAdmin.disconnect();

  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'lab32', alg: 'ES256', use: 'sig' };
  const auth = express().get('/.well-known/jwks.json', (req, res) => res.json({ keys: [jwk] }))
    .post('/oauth/token', (req, res) => res.json({ access_token: 'lab32-service-token', token_type: 'Bearer', expires_in: 3600 }));
  const product = express()
    .get('/internal/prices', (req, res) => (productFault() ? res.status(500).json({ title: 'lab fault' }) : res.json({
      data: String(req.query.skus).split(',').map((sku) => ({ sku, name: sku, priceMinor: 1999, currency: 'EUR' })) })))
    .get(/^\/products/, (req, res) => res.json({ id: 'prd_1', name: 'Blue mug' }));
  const fakes = await Promise.all([[auth, 3001], [product, 3002]].map(([app, port]) => new Promise((r) => { const s = app.listen(port, DOCKER0, () => r(s)); })));
  // one token per customer: checkout allows 10 per customer per 10 min (Part 21) — load tests need many customers
  const tokens = await Promise.all(Array.from({ length: customers }, (_, i) => new SignJWT({ roles: ['customer'] }).setProtectedHeader({ alg: 'ES256', kid: 'lab32' })
    .setSubject(`usr_${i}`).setIssuer('http://auth-service:3001').setAudience('shopflow-api').setIssuedAt().setExpirationTime('2h').sign(privateKey)));
  let n = 0;
  const orderDb = `postgresql://order_svc:${e.ORDER_DB_PASSWORD}@127.0.0.1:5432/order_db`;

  return {
    env: e,
    tokens,
    orderDb,
    /** stock for MUG-BLUE, written by inventory-service's own use case (after its migration Job ran) */
    async seedStock(units = 1_000_000) {
      const inv = buildInventory(inventoryConfig({ NODE_ENV: 'test', DATABASE_URL: `postgresql://inventory_svc:${e.INVENTORY_DB_PASSWORD}@127.0.0.1:5432/inventory_db`, JWT_ISSUER: 'x', JWT_AUDIENCE: 'x', JWKS_URL: 'http://unused.local/jwks' }), { logger: quiet, jwks: {} });
      await inv.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_1', variants: [{ sku: 'MUG-BLUE' }] } });
      await inv.useCases.adjustStock({ sku: 'MUG-BLUE', delta: units, reason: 'RECEIVED', actor: 'lab', context: { requestId: 'r', correlationId: 'c' } });
      await inv.pool.end();
    },
    async checkout() {
      n += 1;
      try {
        const res = await fetch(`${INGRESS}/api/v1/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[n % tokens.length]}`, 'idempotency-key': randomUUID() },
          body: JSON.stringify({ currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 1 }], paymentToken: 'tok_ok',
            shippingAddress: { recipientName: 'Kim Lee', line1: 'Main St 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' } }),
          signal: AbortSignal.timeout(10_000),
        });
        await res.arrayBuffer();
        return res.status;
      } catch (err) { return err.cause?.code ?? err.name; }
    },
    async ordersByStatus() {
      const c = new pg.Client({ connectionString: orderDb }); await c.connect();
      const { rows } = await c.query('SELECT status, count(*)::int AS n FROM orders GROUP BY status ORDER BY status');
      await c.end();
      return Object.fromEntries(rows.map((r) => [r.status, r.n]));
    },
    async cleanup({ deleteNamespace = true } = {}) {
      if (deleteNamespace) kubectl(['delete', 'namespace', 'shopflow', 'monitoring', '--ignore-not-found', '--wait=true', '--timeout=180s'], { allowFail: true });
      for (const f of fakes) f.close();
      const a = new pg.Client({ connectionString: ADMIN });
      await a.connect();
      for (const s of dbs) { await a.query(`DROP DATABASE IF EXISTS ${s}_db WITH (FORCE)`); await a.query(`DROP ROLE IF EXISTS ${s}_svc`); }
      await a.end();
      rmq('delete_vhost', 'shopflow'); rmq('delete_user', 'shopflow');
    },
  };
}

/** wait until every Job in the namespace completed and every Deployment/StatefulSet rolled out */
export async function waitReady(ns = 'shopflow', timeoutS = 180) {
  const end = Date.now() + timeoutS * 1000;
  for (const job of kubectl(['-n', ns, 'get', 'jobs', '-o', 'name'], { allowFail: true }).out.split('\n').filter(Boolean)) {
    kubectl(['-n', ns, 'wait', '--for=condition=complete', job, `--timeout=${timeoutS}s`]);
  }
  for (const kind of ['deployment', 'statefulset']) {
    for (const obj of kubectl(['-n', ns, 'get', kind, '-o', 'name']).split('\n').filter(Boolean)) {
      kubectl(['-n', ns, 'rollout', 'status', obj, `--timeout=${Math.max(5, Math.round((end - Date.now()) / 1000))}s`]);
    }
  }
  await sleep(1_000);
}

export { sleep, execFileSync };
