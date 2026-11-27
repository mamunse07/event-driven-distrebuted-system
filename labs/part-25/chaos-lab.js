#!/usr/bin/env node
/**
 * Part 25.7 lab C — two chaos experiments against the REAL order-service (its HTTP app, container,
 * resilient catalog client and PostgreSQL), with product-service behind tools/chaos-proxy.js.
 *
 *   load (20 checkouts/s, open loop) ──▶ order-service ──▶ chaos-proxy ──▶ fake product-service (/internal/prices)
 *                                         └── PostgreSQL (real)
 *
 *   E1a product-service answers 1 s late, breaker window 10 s (the Part 7 setting)
 *   E1b the same fault, breaker window 3 s       (the fix E1a led to — PRODUCT_SERVICE_BREAKER_WINDOW_MS)
 *   E2  product-service resets every connection (a dead dependency), window 3 s
 *
 * Each experiment: baseline 4 s → fault 8 s → recovery 9 s. Hypotheses are written BEFORE the run.
 * Abort guard: if order-service's own health probe fails, or checkout p99 > 3 s in any second, the
 * fault is removed at once.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-25/chaos-lab.js
 */
import pg from 'pg';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { Agent, fetch } from 'undici';
import { startChaosProxy } from '../../tools/chaos-proxy.js';
import { runExperiment } from '../../tools/chaos-experiment.js';
import { loadConfig } from '../../services/order-service/src/config.js';
import { buildContainer } from '../../services/order-service/src/container.js';
import { createHttpApp } from '../../services/order-service/src/adapters/http/app.js';
import { migrate } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../../services/order-service/test/support/test-auth.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `chaos_lab_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
await migrate(DATABASE_URL, quiet);

// fake product-service: prices only
const product = express();
product.get('/internal/prices', (req, res) => {
  const skus = String(req.query.skus ?? '').split(',').filter(Boolean);
  res.json({ data: skus.map((sku) => ({ sku, name: `Product ${sku}`, priceMinor: 1999, currency: 'EUR' })) });
});
const productServer = await listen(product);
const proxy = await startChaosProxy({ target: `http://127.0.0.1:${productServer.address().port}` });

const auth = await createTestAuth();
async function startOrderService(windowMs) {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL, PRODUCT_SERVICE_URL: proxy.url, JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE,
    JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0', PRODUCT_SERVICE_BREAKER_WINDOW_MS: String(windowMs),
    // otherwise production defaults (Part 7): timeout 300 ms, deadline 700 ms, 2 attempts; breaker 50 % of ≥10 calls, 5 s reset
  });
  const c = buildContainer(config, { logger: quiet, jwks: auth.jwks });
  const server = await listen(createHttpApp(c));
  return { c, server, url: `http://127.0.0.1:${server.address().port}` };
}
let svc;
const tokens = await Promise.all(Array.from({ length: 50 }, (_, i) => auth.token({ sub: `usr_chaos_${i}` })));
let next = 0;
const dispatcher = new Agent({ connections: 256 });
const body = JSON.stringify({
  currency: 'EUR', items: [{ sku: 'TSHIRT-RED-M', quantity: 1 }], paymentToken: 'tok_visa',
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
});
async function checkout() {
  const r = await fetch(`${svc.url}/orders`, {
    method: 'POST', dispatcher, body, signal: AbortSignal.timeout(2_000),           // the gateway's checkout timeout
    headers: {
      'content-type': 'application/json', authorization: `Bearer ${tokens[(next += 1) % tokens.length]}`,
      'idempotency-key': randomUUID(), 'x-timeout-ms': '1900',                        // what the gateway sends
    },
  });
  await r.arrayBuffer();
  return { ok: r.status === 202, status: r.status, retryAfter: r.headers.get('retry-after') };
}
const probe = async () => ({ ok: (await fetch(`${svc.url}/health/ready`, { dispatcher, signal: AbortSignal.timeout(1_000) })).status === 200 });

const CLEAR = { latencyMs: 0, resetConnections: false };
function phases(fault) {
  // a 50 ms timeline of (time, circuit state, product-service requests) — the proxy's counter is cumulative
  let timeline = [];
  let timer = null;
  let faultAt = 0;
  const sample = () => timeline.push({ t: performance.now(), circuit: svc.c.catalog.stats().circuit, hits: proxy.stats.requests });
  const window = (from, to) => timeline.filter((x) => x.t >= from && x.t <= to);
  const hitsBetween = (from, to) => { const w = window(from, to); return w.length ? w.at(-1).hits - w[0].hits : 0; };
  let phaseStart = 0;
  const begin = () => { phaseStart = performance.now(); timeline = []; clearInterval(timer); timer = setInterval(sample, 50); sample(); };
  const observe = () => {
    sample();
    const end = performance.now();
    const firstOpen = timeline.find((x) => x.circuit === 'open');
    return {
      productHits: hitsBetween(phaseStart, end),
      openedAfterMs: firstOpen ? Math.round(firstOpen.t - faultAt) : null,
      hitsLast4s: hitsBetween(end - 4_000, end),
      circuitAtEnd: timeline.at(-1).circuit,
    };
  };
  return [
    { name: 'baseline', durationMs: 4_000, inject: begin, observe },
    { name: 'fault', durationMs: 8_000, inject: () => { begin(); faultAt = performance.now(); proxy.set(fault); }, observe },
    { name: 'recovery', durationMs: 9_000, inject: () => { begin(); proxy.set(CLEAR); }, observe: () => { const o = observe(); clearInterval(timer); return o; } },
  ];
}
const common = (label) => [
  { name: 'steady state: baseline success ≥ 99 % and p99 < 300 ms', check: (p) => p.baseline.successRate >= 0.99 && p.baseline.p99 < 300 },
  { name: `${label}: no checkout hangs — fault p99 < 1 000 ms (budget 1 900)`, check: (p) => p.fault.p99 < 1_000 },
  { name: `${label}: failures are honest — only 503 + Retry-After, never 500`, check: (p) => Object.keys(p.fault.byStatus).every((s) => s === '202' || s === '503') },
  { name: `${label}: the circuit opens within 2 s of the fault`, check: (p) => p.fault.openedAfterMs !== null && p.fault.openedAfterMs <= 2_000 },
  { name: `${label}: while open, product-service is left alone — ≤ 2 requests in the fault's last 4 s`, check: (p) => p.fault.hitsLast4s <= 2 },
  { name: `${label}: order-service stays healthy — every readiness probe passes`, check: (p) => p.fault.probe.successRate === 1 },
  { name: `${label}: recovers by itself — last 3 s of recovery ≥ 99 % success`, check: (p) => p.recovery.last3s.successRate >= 0.99 },
];

const experiments = [
  { title: 'E1a product-service 1 s slow — breaker window 10 s (Part 7)', id: 'E1a', windowMs: 10_000, fault: { latencyMs: 1_000 } },
  { title: 'E1b product-service 1 s slow — breaker window 3 s', id: 'E1b', windowMs: 3_000, fault: { latencyMs: 1_000 } },
  { title: 'E2 product-service down (connection reset) — window 3 s', id: 'E2', windowMs: 3_000, fault: { resetConnections: true } },
];
for (const e of experiments) {
  svc = await startOrderService(e.windowMs);
  const result = await runExperiment({
    title: e.title, rate: 20, request: checkout, probe, phases: phases(e.fault),
    hypotheses: common(e.id),
    abortIf: (s, pr) => (pr.requests && pr.successRate < 1 ? 'readiness probe failed' : s.p99 > 3_000 ? 'checkout p99 > 3 s' : null),
    rollback: () => proxy.set(CLEAR),
  });
  console.log(`\n${result.title}${result.aborted ? `  — ABORTED (${result.aborted})` : ''}`);
  console.table(Object.entries(result.byPhase).map(([phase, r]) => ({
    phase, checkouts: r.requests, success: `${(100 * r.successRate).toFixed(1)} %`, 'p50 ms': Math.round(r.p50), 'p99 ms': Math.round(r.p99),
    statuses: Object.entries(r.byStatus).map(([k, v]) => `${k}×${v}`).join(' '),
    'product-service hits': r.productHits, 'opened after ms': phase === 'fault' ? r.openedAfterMs ?? 'never' : '',
    'hits in last 4 s': r.hitsLast4s, 'circuit at end': r.circuitAtEnd, 'last 3 s success': `${(100 * r.last3s.successRate).toFixed(0)} %`,
  })));
  console.table(result.verdicts);
  svc.server.closeAllConnections(); svc.server.close();
  await svc.c.catalog.close();
  await svc.c.pool.end();
}

await dispatcher.close();
await proxy.close();
productServer.closeAllConnections(); productServer.close();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
