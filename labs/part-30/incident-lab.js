#!/usr/bin/env node
/**
 * Part 30 lab — two incidents on the real checkout path, and which alerts notice them, when.
 *
 * The real processes (labs/support/shopflow-stack.js) under steady traffic: 4 checkouts/s through the gateway.
 * Prometheus evaluates ShopFlow's rules TIME-COMPRESSED ×60 (1 h → 60 s, `for: 2m` → 2 s): the SLO burn-rate
 * alerts (slo-rules.yml, from slos.yaml), the cause alerts (alerts.yml) and RED/USE (red-use-rules.yml).
 *
 *   A. ASYNC failure  t=40 s   the payment worker is killed (SIGKILL)  → restarted at t=100 s
 *                     the edge keeps answering 202: every checkout LOOKS fine
 *   B. SYNC failure   t=150 s  product-service answers 500 for 30 s   → order-service cannot price orders
 *
 * Recorded every second: each alert's state (pending → firing → resolved), the four SLIs, RED/USE signals.
 *   node labs/part-30/incident-lab.js
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import YAML from 'yaml';
import pg from 'pg';
import { startStack } from '../support/shopflow-stack.js';
import { generate } from '../../tools/slo-rules.js';
import { budgetReport } from '../../tools/error-budget.js';

const OBS = new URL('../../infrastructure/observability/', import.meta.url).pathname;
const SCALE = 60;
const RUN = `lab30_${process.pid}`;
const dir = `/tmp/claude-0/obs/${RUN}-rules`;
mkdirSync(dir, { recursive: true });
// same rules, windows and `for` divided by 60 — names unchanged, so the alert names are the production ones
const scaleText = (t) => t
  .replace(/\[(\d+)([smhd])\]/g, (_, n, u) => `[${Math.max(1, Math.round((Number(n) * { s: 1, m: 60, h: 3600, d: 86400 }[u]) / SCALE))}s]`)
  .replace(/for: (\d+)([smhd])/g, (_, n, u) => `for: ${Math.max(1, Math.round((Number(n) * { s: 1, m: 60, h: 3600, d: 86400 }[u]) / SCALE))}s`);
writeFileSync(`${dir}/slo-rules.yml`, generate(YAML.parse(readFileSync(`${OBS}slos.yaml`, 'utf8')), { scale: SCALE }));
writeFileSync(`${dir}/alerts.yml`, scaleText(readFileSync(`${OBS}alerts.yml`, 'utf8')));
writeFileSync(`${dir}/red-use-rules.yml`, scaleText(readFileSync(`${OBS}red-use-rules.yml`, 'utf8')));

const stack = await startStack({ run: RUN, ruleFiles: [`${dir}/slo-rules.yml`, `${dir}/alerts.yml`, `${dir}/red-use-rules.yml`] });
const T0 = Date.now();
const t = () => Math.round((Date.now() - T0) / 1000);

// ---- traffic: 4 checkouts/s, fire-and-forget (an open model: failures do not slow the arrivals)
const statusCount = new Map();
let traffic = true;
const loop = (async () => {
  while (traffic) {
    stack.checkout().then((s) => statusCount.set(s, (statusCount.get(s) ?? 0) + 1));
    await sleep(250);
  }
})();

// ---- observation every second
const transitions = [];            // { alert, severity, state, t }
const lastState = new Map();
const samples = [];
const val = async (q) => { const r = await stack.promql(q); return r.length ? Number(r[0].value[1]) : null; };
const observe = (async () => {
  while (traffic) {
    const now = new Map();
    for (const a of await stack.alerts()) {
      const key = `${a.labels.alertname}${a.labels.instance ? ` (${a.labels.instance.split(':')[1]})` : ''}`;
      now.set(key, { state: a.state, severity: a.labels.severity });
    }
    for (const [k, v] of now) if (lastState.get(k)?.state !== v.state) transitions.push({ alert: k, severity: v.severity, state: v.state, t: t() });
    for (const [k, v] of lastState) if (!now.has(k)) transitions.push({ alert: k, severity: v.severity, state: 'resolved', t: t() });
    lastState.clear(); for (const [k, v] of now) lastState.set(k, v);
    if (t() % 5 === 0) {
      samples.push({
        t: t(),
        'availability err 5m': await val('slo:sli_error:ratio_rate5m{slo="checkout-availability"}'),
        'completion err 5m': await val('slo:sli_error:ratio_rate5m{slo="checkout-completion"}'),
        'latency err 5m': await val('slo:sli_error:ratio_rate5m{slo="checkout-latency"}'),
        'payment queue ready': await val('queue:messages_ready:sum{queue="payment-service.process"}'),
        'order API p99 s': await val('service:http_duration_seconds:p99_5m{service="order-service"}'),
        'order API 5xx ratio': await val('service:http_errors:ratio_rate5m{service="order-service"}'),
      });
    }
    await sleep(1_000);
  }
})();

const marks = [];
const at = async (sec, label, fn) => { while (t() < sec) await sleep(100); marks.push({ t: t(), event: label }); await fn(); };
await at(40, 'A: payment worker killed (SIGKILL)', () => stack.kill('payment-service-worker'));
await at(100, 'A: payment worker restarted', () => stack.restart('payment-service-worker'));
await at(150, 'B: product-service starts answering 500', () => { stack.faults.product = true; });
await at(180, 'B: product-service healthy again', () => { stack.faults.product = false; });
await at(230, 'end of traffic', () => { traffic = false; });
await loop; await observe;

// what the customers of incident A experienced: orders and how long they took to be decided
const db = new pg.Client({ connectionString: stack.dbUrl('order') });
await db.connect();
const { rows: [late] } = await db.query(`
  SELECT count(*)::int AS orders,
         count(*) FILTER (WHERE o.status IN ('CONFIRMED','CANCELLED'))::int AS decided,
         round(max(extract(epoch FROM t.at - o.created_at)))::int AS slowest_s,
         count(*) FILTER (WHERE extract(epoch FROM t.at - o.created_at) > 60)::int AS over_60s
    FROM orders o LEFT JOIN LATERAL (SELECT min(occurred_at) AS at FROM order_timeline tl
                                      WHERE tl.order_id = o.id AND tl.status IN ('CONFIRMED','CANCELLED')) t ON true`);
await db.end();
const budget = await budgetReport('http://127.0.0.1:9090');
await stack.stop();
rmSync(dir, { recursive: true, force: true });

console.log(`Steady 4 checkouts/s for ${t()} s through the gateway; HTTP statuses: ${[...statusCount].sort().map(([s, n]) => `${s}×${n}`).join(', ')}`);
console.log('\nInjected events');
console.table(marks);
console.log('\nAlert transitions (rules time-compressed ×60: "1h" window = 60 s, "for: 2m" = 2 s)');
console.table(transitions);
console.log('\nSignals every 5 s (5m windows = 5 s here)');
console.table(samples.map((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(3) : v]))));
console.log('\nOrders (order_db): decided, slowest, decided after more than 60 s');
console.table([late]);
console.log('npm run slo:budget at the end ("28 d" = 11.2 h here: the 4-minute lab IS the whole window — see the chapter):');
console.table(budget);
process.exit(0);
