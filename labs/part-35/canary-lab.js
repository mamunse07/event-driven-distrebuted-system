#!/usr/bin/env node
/**
 * Part 35.5 lab — tools/canary-analysis.js against a REAL Prometheus scraping REAL service-kit metrics.
 *
 *   two "stable" order-service pods + one "canary" (labs/part-35/canary/app.js), Prometheus scraping all three
 *   every 2 s with a `track` label (as the Kubernetes pod label becomes one — Part 32.8), load at 150 req/s.
 *   Per scenario: restart the canary as a different "release", load for 70 s, analyse the last minute.
 *
 *   PROMETHEUS=/path/to/prometheus node labs/part-35/canary-lab.js
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PROM = process.env.PROMETHEUS ?? 'prometheus';
const work = mkdtempSync(join(tmpdir(), 'canary-lab-'));
const children = [];
const pods = { 'stable-a': { port: 18081, metrics: 19081, track: 'stable' }, 'stable-b': { port: 18082, metrics: 19082, track: 'stable' }, canary: { port: 18083, metrics: 19083, track: 'canary' } };

function start(name, env = {}) {
  const p = pods[name];
  const child = spawn(process.execPath, [join(HERE, 'canary', 'app.js')], {
    env: { ...process.env, PORT: String(p.port), METRICS_PORT: String(p.metrics), ...env }, stdio: 'ignore',
  });
  children.push(child);
  p.child = child;
  return child;
}
async function restartCanary(env) {
  pods.canary.child?.kill('SIGTERM');
  await sleep(300);
  start('canary', env);
  await sleep(500);
}

// Prometheus: three static targets, labelled like the Kubernetes discovery would label them
writeFileSync(join(work, 'prometheus.yml'), `global: { scrape_interval: 2s, evaluation_interval: 2s }
scrape_configs:
  - job_name: order-service
    static_configs:
${Object.entries(pods).map(([n, p]) => `      - { targets: ["127.0.0.1:${p.metrics}"], labels: { pod: "${n}", track: "${p.track}" } }`).join('\n')}
`);
const prom = spawn(PROM, [`--config.file=${join(work, 'prometheus.yml')}`, `--storage.tsdb.path=${join(work, 'data')}`,
  '--web.listen-address=127.0.0.1:19090', '--log.level=warn'], { stdio: 'ignore' });
children.push(prom);
const cleanup = () => { for (const c of children) c.kill('SIGTERM'); rmSync(work, { recursive: true, force: true }); };
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

// open-loop load, weighted per pod (the canary's share is what a Service or a mesh weight would give it)
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
let weights = { 'stable-a': 1, 'stable-b': 1, canary: 1 };
let running = true;
async function load(rps) {
  let i = 0;
  const t0 = performance.now();
  while (running) {
    const total = Object.values(weights).reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    const name = Object.keys(weights).find((k) => (r -= weights[k]) < 0) ?? 'stable-a';
    http.get({ host: '127.0.0.1', port: pods[name].port, path: `/orders/ord-${i % 1000}`, agent }, (res) => res.resume()).on('error', () => {});
    i += 1;
    const wait = t0 + (i * 1000) / rps - performance.now();
    if (wait > 0) await sleep(wait);
  }
}

const scenarios = [
  { name: 'A  canary = same build as stable', env: {} },
  { name: 'B  canary answers 5 % of requests with 500', env: { FAIL_RATE: '0.05' } },
  { name: 'C  canary 150 ms slower', env: { EXTRA_LATENCY_MS: '150' } },
  { name: 'D  canary 0.4 % errors, stable 0.2 % (noise)', env: { FAIL_RATE: '0.004' }, stableEnv: { FAIL_RATE: '0.002' } },
  { name: 'E  canary gets 0.5 % of the traffic', env: {}, weights: { 'stable-a': 1, 'stable-b': 1, canary: 0.01 } },
];

start('stable-a'); start('stable-b');
await sleep(1500);
load(150);
const rows = [];
for (const s of scenarios) {
  if (s.stableEnv || pods['stable-a'].env) {
    for (const n of ['stable-a', 'stable-b']) { pods[n].child.kill('SIGTERM'); }
    await sleep(300);
    for (const n of ['stable-a', 'stable-b']) { start(n, s.stableEnv ?? {}); pods[n].env = s.stableEnv; }
  }
  weights = s.weights ?? { 'stable-a': 1, 'stable-b': 1, canary: 1 };
  await restartCanary(s.env);
  await sleep(70_000);
  let out;
  try {
    out = execFileSync(process.execPath, [join(ROOT, 'tools', 'canary-analysis.js'), '--prometheus', 'http://127.0.0.1:19090',
      '--service', 'order-service', '--window', '1m'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    out = { code: 0, json: JSON.parse(out) };
  } catch (err) {
    out = { code: err.status, json: JSON.parse(err.stdout) };
  }
  const h = out.json.history[0];
  rows.push({
    scenario: s.name, verdict: out.json.verdict, exit: out.code,
    'req c/s': `${h.requests.canary}/${h.requests.stable}`,
    '5xx % c/s': `${(100 * h.errorRatio.canary).toFixed(2)}/${(100 * h.errorRatio.stable).toFixed(2)}`,
    z: h.z ?? '-', 'p99 ms c/s': `${h.p99Ms.canary}/${h.p99Ms.stable}`, reason: h.reasons.join('; ') || '-',
  });
  console.log(JSON.stringify(rows.at(-1)));
}
running = false;
console.table(rows);
process.exit(0);
