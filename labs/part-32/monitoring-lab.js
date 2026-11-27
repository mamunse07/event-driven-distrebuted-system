#!/usr/bin/env node
/**
 * Part 32.6 lab — Prometheus in the cluster (service discovery through RBAC) and Alertmanager routing
 * (closing Part 30.4: pages and tickets reach DIFFERENT receivers).
 *
 *   1. what Prometheus discovered: targets by service/component, from the Kubernetes API
 *   2. the Part 30 incident again: payment-service-worker scaled to 0 for 60 s under 4 checkouts/s
 *      → which notifications arrive at the pager and at the ticket queue, and when
 * Rules: the production files, time-compressed ×12 (1 h → 5 min, for: 2m → 10 s) because the scrape is 5 s.
 *
 *   node labs/part-32/monitoring-lab.js
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import YAML from 'yaml';
import { generate } from '../../tools/slo-rules.js';
import { prepareHost, applyOverlay, waitReady, kubectl, kjson, sleep, ROOT, DOCKER0 } from '../support/k8s-lab.js';

const SCALE = 12;
const OBS = join(ROOT, 'infrastructure/observability');
const unit = { s: 1, m: 60, h: 3600, d: 86400 };
const scaleText = (t) => t
  .replace(/\[(\d+)([smhd])\]/g, (_, n, u) => `[${Math.max(1, Math.round((Number(n) * unit[u]) / SCALE))}s]`)
  .replace(/for: (\d+)([smhd])/g, (_, n, u) => `for: ${Math.max(1, Math.round((Number(n) * unit[u]) / SCALE))}s`);
const promql = (q) => JSON.parse(kubectl(['get', '--raw', `/api/v1/namespaces/monitoring/services/prometheus:9090/proxy/api/v1/query?query=${encodeURIComponent(q)}`])).data.result;

// the "pager" and the "ticket queue": Alertmanager's webhooks
const T0 = Date.now();
const t = () => Math.round((Date.now() - T0) / 1000);
const received = [];
const hooks = express().use(express.json()).post('/:receiver', (req, res) => {
  for (const a of req.body.alerts) received.push({ t: t(), receiver: req.params.receiver, alert: a.labels.alertname, severity: a.labels.severity, status: a.status, slo: a.labels.slo ?? '' });
  res.sendStatus(200);
});
const hookServer = await new Promise((r) => { const s = hooks.listen(3904, DOCKER0, () => r(s)); });

const lab = await prepareHost({ customers: 2_000 });
try {
  applyOverlay();
  applyOverlay(join(ROOT, 'infrastructure/k8s/monitoring'));
  const rules = { 'slo-rules.yml': generate(YAML.parse(readFileSync(join(OBS, 'slos.yaml'), 'utf8')), { scale: SCALE }),
    'alerts.yml': scaleText(readFileSync(join(OBS, 'alerts.yml'), 'utf8')), 'red-use-rules.yml': scaleText(readFileSync(join(OBS, 'red-use-rules.yml'), 'utf8')) };
  kubectl(['apply', '-f', '-'], { input: JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'prometheus-rules', namespace: 'monitoring' }, data: rules }) });
  kubectl(['-n', 'monitoring', 'rollout', 'restart', 'deploy/prometheus']);   // the rules ConfigMap came after its first start
  await waitReady();
  await waitReady('monitoring');
  await lab.seedStock();
  await sleep(20_000);

  // ---- 1
  console.log('1. Targets Prometheus found through the Kubernetes API (namespace shopflow, annotated pods)');
  console.table(promql('count by (job, service, component) (up)').map((r) => ({ job: r.metric.job, service: r.metric.service ?? '—', component: r.metric.component ?? '—', 'targets up': promql(`sum(up{job="${r.metric.job}"${r.metric.service ? `,service="${r.metric.service}",component="${r.metric.component}"` : ''}})`)[0]?.value[1], targets: r.value[1] })));
  console.log(`  rules loaded: ${JSON.parse(kubectl(['get', '--raw', '/api/v1/namespaces/monitoring/services/prometheus:9090/proxy/api/v1/rules'])).data.groups.reduce((n, g) => n + g.rules.length, 0)}`);

  // ---- 2
  console.log('\n2. payment-service-worker → 0 replicas for 60 s, 4 checkouts/s throughout (rules ×12: "1h" = 5 min)');
  let traffic = true;
  const statuses = {};
  const load = (async () => { while (traffic) { lab.checkout().then((s) => { statuses[s] = (statuses[s] ?? 0) + 1; }); await sleep(250); } })();
  const marks = [];
  const mark = (event) => marks.push({ t: t(), event });
  await sleep(30_000);
  mark('payment-service-worker scaled to 0'); kubectl(['-n', 'shopflow', 'scale', 'deploy/payment-service-worker', '--replicas=0']);
  await sleep(60_000);
  mark('payment-service-worker scaled to 1'); kubectl(['-n', 'shopflow', 'scale', 'deploy/payment-service-worker', '--replicas=1']);
  await sleep(150_000);
  mark('end');
  traffic = false; await load;
  console.table(marks);
  console.log(`  checkouts: ${JSON.stringify(statuses)}   orders: ${JSON.stringify(await lab.ordersByStatus())}`);
  console.log('\n  Notifications received (Alertmanager → webhook receivers):');
  console.table(received);
} finally {
  hookServer.close();
  await lab.cleanup();
}
