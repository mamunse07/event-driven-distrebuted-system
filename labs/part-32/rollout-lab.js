#!/usr/bin/env node
/**
 * Part 32.8 lab — rolling update, rollback, blue/green and canary for api-gateway, under steady traffic.
 *
 * Traffic: 40 req/s GET /api/v1/products/prd_1 through the Ingress (public route → gateway → product fake).
 * Which version served a request: each gateway pod's own request counter, read before/after through the
 * API server's pod proxy (the counter is `gateway_request_duration_seconds_count`, the version comes from the
 * pod's image).
 *
 *   1. rolling update 0.31.0 → 0.32.0      (maxSurge 1, maxUnavailable 0, readiness, 5 s in-process drain)
 *   2. rollout undo                        (back to 0.31.0)
 *   3. the same rolling restart with SHUTDOWN_DRAIN_MS=0
 *   4. blue/green: two Deployments, the Service's selector switches from blue to green, and back
 *   5. canary: 2 stable pods + 1 canary pod behind one Service
 *
 *   node labs/part-32/rollout-lab.js
 */
import http from 'node:http';
import { prepareHost, applyOverlay, waitReady, kubectl, kjson, sleep, INGRESS } from '../support/k8s-lab.js';

const NS = ['-n', 'shopflow'];
const OLD = 'shopflow/api-gateway:0.31.0';
const NEW = 'shopflow/api-gateway:0.32.0';
const lab = await prepareHost({ customers: 50 });

// ---- steady traffic, every response recorded
const log = [];
let traffic = true;
// node:http, not fetch: fetch drops a custom Host header, and blue/green is routed by host. A customer token
// spreads the traffic over users — anonymous traffic from one IP hits the edge limit (120/min, Part 22.3).
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
let n = 0;
function hit(host) {
  const t = Date.now();
  return new Promise((resolve) => {
    const req = http.get(`${INGRESS}/api/v1/products/prd_1`, { agent, timeout: 5_000,
      headers: { ...(host ? { host } : {}), authorization: `Bearer ${lab.tokens[(n += 1) % lab.tokens.length]}` } }, (res) => {
      res.resume(); res.on('end', () => { log.push({ t, host, status: res.statusCode }); resolve(); });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TimeoutError' })));
    req.on('error', (err) => { log.push({ t, host, status: err.code ?? err.name }); resolve(); });
  });
}
let target = null;                                          // Host header: null = the main Ingress rule
const loop = (async () => { while (traffic) { hit(target); await sleep(25); } })();
const errorsBetween = (a, b) => {
  const win = log.filter((r) => r.t >= a && r.t < b);
  const bad = {}; for (const r of win.filter((x) => x.status !== 200)) bad[r.status] = (bad[r.status] ?? 0) + 1;
  return { requests: win.length, errors: Object.entries(bad).map(([k, v]) => `${k}×${v}`).join(' ') || 0 };
};

// per-pod request counters, via the API server's pod proxy
const podCount = (pod) => {
  const text = kubectl(['get', '--raw', `/api/v1/namespaces/shopflow/pods/${pod}:9464/proxy/metrics`], { allowFail: true }).out;
  return [...text.matchAll(/^gateway_request_duration_seconds_count\{[^}]*\} (\d+)/gm)].reduce((n, m) => n + Number(m[1]), 0);
};
const gatewayPods = (selector) => kjson([...NS, 'get', 'pods', '-l', selector]).items
  .filter((p) => p.status.phase === 'Running' && !p.metadata.deletionTimestamp)
  .map((p) => ({ name: p.metadata.name, image: p.spec.containers[0].image, track: p.metadata.labels.track ?? p.metadata.labels.color ?? 'stable' }));
const shareByVersion = async (selector, seconds) => {
  const pods = gatewayPods(selector);
  const before = Object.fromEntries(pods.map((p) => [p.name, podCount(p.name)]));
  await sleep(seconds * 1000);
  const by = {};
  for (const p of pods) { const key = `${p.image.split(':')[1]} (${p.track})`; by[key] = (by[key] ?? 0) + podCount(p.name) - before[p.name]; }
  const total = Object.values(by).reduce((a, b) => a + b, 0);
  return Object.entries(by).map(([k, v]) => `${k}: ${v} (${Math.round((100 * v) / total)} %)`).join(' · ');
};
async function rollout(label, fn, deploy = 'api-gateway') {
  const a = Date.now();
  fn();
  kubectl([...NS, 'rollout', 'status', `deploy/${deploy}`, '--timeout=180s']);
  await sleep(6_000);                                       // the last old pod drains (5 s) and exits
  const b = Date.now();
  return { step: label, 'rollout s': +((b - a) / 1000 - 6).toFixed(1), ...errorsBetween(a, b) };
}

try {
  applyOverlay();
  await waitReady();
  kubectl([...NS, 'set', 'image', 'deploy/api-gateway', `api-gateway=${OLD}`]);   // start from the previous release
  kubectl([...NS, 'rollout', 'status', 'deploy/api-gateway', '--timeout=180s']);
  await sleep(10_000);
  const rows = [];
  rows.push({ step: 'steady, 10 s', 'rollout s': '—', ...errorsBetween(Date.now() - 10_000, Date.now()) });

  // ---- 1–3
  rows.push(await rollout('1. rolling update 0.31.0 → 0.32.0', () => kubectl([...NS, 'set', 'image', 'deploy/api-gateway', `api-gateway=${NEW}`])));
  rows.push(await rollout('2. kubectl rollout undo (→ 0.31.0)', () => kubectl([...NS, 'rollout', 'undo', 'deploy/api-gateway'])));
  await rollout('   (set SHUTDOWN_DRAIN_MS=0)', () => kubectl([...NS, 'set', 'env', 'deploy/api-gateway', 'SHUTDOWN_DRAIN_MS=0']));
  rows.push(await rollout('3. rolling restart, SHUTDOWN_DRAIN_MS=0', () => kubectl([...NS, 'rollout', 'restart', 'deploy/api-gateway'])));
  await rollout('   (back to SHUTDOWN_DRAIN_MS=5000)', () => kubectl([...NS, 'set', 'env', 'deploy/api-gateway', 'SHUTDOWN_DRAIN_MS-']));
  rows.push(await rollout('   rolling restart, SHUTDOWN_DRAIN_MS=5000', () => kubectl([...NS, 'rollout', 'restart', 'deploy/api-gateway'])));
  console.log(`Traffic: 40 req/s through the Ingress. api-gateway: 2 replicas, maxSurge 1, maxUnavailable 0.`);
  console.table(rows);
  const history = kubectl([...NS, 'rollout', 'history', 'deploy/api-gateway']).split('\n').filter((l) => /^\d/.test(l)).length;
  console.log(`  kubectl rollout history: ${history} revisions kept (revisionHistoryLimit 5)`);

  // ---- 4. blue/green
  console.log('\n4. Blue/green: Deployment gw-blue (0.31.0) and gw-green (0.32.0), 1 pod each; Service gw-bg selects ONE colour');
  kubectl([...NS, 'patch', 'hpa', 'api-gateway', '--type', 'merge', '-p', '{"spec":{"minReplicas":1}}']);   // make room on the node
  kubectl([...NS, 'scale', 'deploy/api-gateway', '--replicas=1']);
  const bg = (color, image) => `apiVersion: apps/v1
kind: Deployment
metadata: { name: gw-${color}, namespace: shopflow }
spec:
  replicas: 1
  selector: { matchLabels: { app.kubernetes.io/name: api-gateway, color: ${color} } }
  template:
    metadata:
      labels: { app.kubernetes.io/name: api-gateway, app.kubernetes.io/component: api, app.kubernetes.io/part-of: shopflow, color: ${color} }
    spec: ${JSON.stringify({ ...kjson([...NS, 'get', 'deploy', 'api-gateway']).spec.template.spec, containers: [{ ...kjson([...NS, 'get', 'deploy', 'api-gateway']).spec.template.spec.containers[0], image }] })}
`;
  kubectl(['apply', '-f', '-'], { input: `${bg('blue', OLD)}---\n${bg('green', NEW)}---
apiVersion: v1
kind: Service
metadata: { name: gw-bg, namespace: shopflow }
spec:
  selector: { app.kubernetes.io/name: api-gateway, color: blue }
  ports: [{ name: http, port: 80, targetPort: http }]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: gw-bg, namespace: shopflow }
spec:
  ingressClassName: traefik
  rules: [{ host: bg.shopflow.lab, http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: gw-bg, port: { name: http } } } }] } }]
` });
  for (const c of ['blue', 'green']) kubectl([...NS, 'rollout', 'status', `deploy/gw-${c}`, '--timeout=180s']);
  target = 'bg.shopflow.lab';
  await sleep(5_000);
  const bgRows = [];
  let a = Date.now();
  bgRows.push({ step: 'selector color=blue', traffic: await shareByVersion('color', 8), ...errorsBetween(a, Date.now()) });
  a = Date.now();
  kubectl([...NS, 'patch', 'svc', 'gw-bg', '-p', '{"spec":{"selector":{"color":"green"}}}']);
  bgRows.push({ step: 'switch → color=green', traffic: await shareByVersion('color', 8), ...errorsBetween(a, Date.now()) });
  a = Date.now();
  kubectl([...NS, 'patch', 'svc', 'gw-bg', '-p', '{"spec":{"selector":{"color":"blue"}}}']);
  bgRows.push({ step: 'rollback → color=blue', traffic: await shareByVersion('color', 8), ...errorsBetween(a, Date.now()) });
  console.table(bgRows);
  kubectl([...NS, 'delete', 'deploy/gw-blue', 'deploy/gw-green', 'svc/gw-bg', 'ingress/gw-bg']);
  kubectl([...NS, 'patch', 'hpa', 'api-gateway', '--type', 'merge', '-p', '{"spec":{"minReplicas":2}}']);
  kubectl([...NS, 'scale', 'deploy/api-gateway', '--replicas=2']);
  target = null;

  // ---- 5. canary
  console.log('\n5. Canary: api-gateway (2 pods, 0.31.0) + api-gateway-canary (1 pod, 0.32.0), same Service');
  kubectl([...NS, 'set', 'image', 'deploy/api-gateway', `api-gateway=${OLD}`]);
  kubectl([...NS, 'rollout', 'status', 'deploy/api-gateway', '--timeout=180s']);
  const stable = kjson([...NS, 'get', 'deploy', 'api-gateway']);
  const canary = {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name: 'api-gateway-canary', namespace: 'shopflow' },
    spec: {
      replicas: 1,
      selector: { matchLabels: { 'app.kubernetes.io/name': 'api-gateway', track: 'canary' } },
      template: {
        metadata: { labels: { ...stable.spec.template.metadata.labels, track: 'canary' }, annotations: stable.spec.template.metadata.annotations },
        spec: { ...stable.spec.template.spec, containers: [{ ...stable.spec.template.spec.containers[0], image: NEW }] },
      },
    },
  };
  kubectl(['apply', '-f', '-'], { input: JSON.stringify(canary) });
  kubectl([...NS, 'rollout', 'status', 'deploy/api-gateway-canary', '--timeout=180s']);
  await sleep(3_000);
  a = Date.now();
  const share = await shareByVersion('app.kubernetes.io/name=api-gateway', 20);
  console.log(`  20 s of traffic: ${share} · errors: ${JSON.stringify(errorsBetween(a, Date.now()))}`);
  a = Date.now();
  // promote. On this 2-CPU node the canary must go first: stable's rollout needs room for its surge pod.
  kubectl([...NS, 'delete', 'deploy/api-gateway-canary']);
  kubectl([...NS, 'set', 'image', 'deploy/api-gateway', `api-gateway=${NEW}`]);
  kubectl([...NS, 'rollout', 'status', 'deploy/api-gateway', '--timeout=180s']);
  await sleep(6_000);
  console.log(`  promote (canary deleted, stable → 0.32.0): ${JSON.stringify(errorsBetween(a, Date.now()))}`);
} finally {
  traffic = false;
  await loop;
  await lab.cleanup();
}
