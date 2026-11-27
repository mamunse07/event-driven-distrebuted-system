#!/usr/bin/env node
/**
 * Part 32.5–32.6 lab — probes, PodDisruptionBudgets, NetworkPolicies and RBAC on the running checkout path.
 *
 *   1. the database goes away for 40 s (pg_ctlcluster stop/start) under 5 checkouts/s:
 *        a) our probes: readiness checks the database, liveness only the process
 *        b) the classic mistake: liveness = /health/ready
 *   2. kubectl drain (ShopFlow pods only) on the single node: what the PDBs allow, what they refuse
 *   3. NetworkPolicy: who may talk to whom (TCP connects from inside real pods)
 *   4. RBAC: what each ServiceAccount may do
 *
 *   node labs/part-32/resilience-lab.js
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { prepareHost, applyOverlay, waitReady, kubectl, kjson, sleep, ROOT } from '../support/k8s-lab.js';

const NS = ['-n', 'shopflow'];
const pg = (action) => spawnSync('pg_ctlcluster', ['16', 'main', action], { stdio: 'ignore' });
const lab = await prepareHost({ customers: 2_000 });

const orderApiPods = () => kjson([...NS, 'get', 'pods', '-l', 'app.kubernetes.io/name=order-service,app.kubernetes.io/component=api']).items.filter((p) => !p.metadata.deletionTimestamp);
const readyEndpoints = () => kjson([...NS, 'get', 'endpointslices', '-l', 'kubernetes.io/service-name=order-service-api']).items
  .flatMap((s) => s.endpoints ?? []).filter((e) => e.conditions?.ready).length;
const restarts = () => orderApiPods().reduce((n, p) => n + (p.status.containerStatuses?.[0]?.restartCount ?? 0), 0);

async function outage(label) {
  const timeline = [];
  let traffic = true;
  const counts = new Map();
  const load = (async () => { while (traffic) { lab.checkout().then((s) => counts.set(s, (counts.get(s) ?? 0) + 1)); await sleep(200); } })();
  const t0 = Date.now();
  const at = () => Math.round((Date.now() - t0) / 1000);
  let window = new Map();
  const snap = (event = '') => {
    const statuses = [...counts].map(([k, v]) => `${k}×${v - (window.get(k) ?? 0)}`).filter((x) => !x.endsWith('×0')).join(' ');
    window = new Map(counts);
    const pods = orderApiPods();
    timeline.push({ t: at(), event, 'ready endpoints': readyEndpoints(), 'pods (phase/ready)': pods.map((p) => `${p.status.phase[0]}/${p.status.containerStatuses?.[0]?.ready ? 'R' : '-'}`).join(' '), restarts: restarts(), 'checkouts since last row': statuses });
  };
  await sleep(5_000); snap('steady');
  pg('stop'); snap('PostgreSQL stopped');
  for (let i = 0; i < 8; i += 1) { await sleep(5_000); snap(); }
  pg('start'); snap('PostgreSQL started');
  for (let i = 0; i < 8; i += 1) { await sleep(5_000); snap(); if (readyEndpoints() === 2 && i >= 2) break; }
  traffic = false; await load;
  console.log(`\n  ${label}`);
  console.table(timeline);
}

try {
  applyOverlay();
  applyOverlay(join(ROOT, 'infrastructure/k8s/monitoring'));   // for its ServiceAccount and Role (4.)
  await waitReady();
  await lab.seedStock();

  // ---- 1
  console.log('1. PostgreSQL down for 40 s under 5 checkouts/s');
  await outage('a) readiness = /health/ready (checks the database), liveness = /health/live (the process)');
  kubectl([...NS, 'patch', 'deploy', 'order-service-api', '--type', 'json', '-p', JSON.stringify([{ op: 'replace', path: '/spec/template/spec/containers/0/livenessProbe/httpGet/path', value: '/health/ready' }])]);
  kubectl([...NS, 'rollout', 'status', 'deploy/order-service-api', '--timeout=120s']);
  await sleep(5_000);
  await outage('b) the same, but liveness = /health/ready');
  kubectl([...NS, 'rollout', 'undo', 'deploy/order-service-api']);
  kubectl([...NS, 'rollout', 'status', 'deploy/order-service-api', '--timeout=180s']);

  // ---- 2
  console.log('\n2. kubectl drain --pod-selector=app.kubernetes.io/part-of=shopflow (one node: evicted pods cannot be rescheduled)');
  const drain = kubectl(['drain', 'shopflow-node-1', '--pod-selector=app.kubernetes.io/part-of=shopflow', '--ignore-daemonsets', '--delete-emptydir-data', '--timeout=40s'], { allowFail: true });
  const lines = `${drain.out}\n${drain.err}`.split('\n');
  const evicted = lines.filter((l) => /evicted$/.test(l)).map((l) => l.replace(/^pod\//, '').replace(/ evicted$/, ''));
  const refused = [...new Set(lines.filter((l) => /disruption budget/.test(l)).map((l) => (l.match(/pods?\/"?([\w-]+)"?/) ?? [])[1]).filter(Boolean))];
  const sample = lines.find((l) => /disruption budget/.test(l)) ?? '';
  const pods = kjson([...NS, 'get', 'pods']).items.filter((p) => !p.metadata.name.includes('migrate'));
  console.log(`  evicted (${evicted.length}): ${evicted.join(', ')}`);
  console.log(`  refused by a PodDisruptionBudget, retried until the timeout (${refused.length}): ${refused.join(', ')}`);
  if (sample) console.log(`    kubectl: "${sample.trim().slice(0, 150)}"`);
  console.log(`  pods now: ${pods.filter((p) => p.status.phase === 'Running').length} Running, ${pods.filter((p) => p.status.phase === 'Pending').length} Pending (node cordoned) · drain exit code ${drain.code}`);
  console.log(`  a checkout during the half-drained state: HTTP ${await lab.checkout()}`);
  for (const pdb of kjson([...NS, 'get', 'pdb']).items) console.log(`    PDB ${pdb.metadata.name.padEnd(26)} allowed disruptions now: ${pdb.status.disruptionsAllowed}`);
  kubectl(['uncordon', 'shopflow-node-1']);
  await waitReady();

  // ---- 3
  console.log('\n3. NetworkPolicy: TCP connect from inside real pods (2 s timeout)');
  const tcp = (from, host, port) => {
    const r = kubectl([...NS, 'exec', from, '--', 'node', '-e', `const s=require('net').connect({host:'${host}',port:${port},timeout:2000});s.on('connect',()=>{console.log('connected');process.exit(0)});s.on('timeout',()=>{console.log('BLOCKED (timeout)');process.exit(0)});s.on('error',e=>{console.log(e.code);process.exit(0)})`], { allowFail: true });
    return r.out || r.err.slice(0, 60);
  };
  const outside = () => {
    const r = kubectl(['-n', 'default', 'run', 'outsider', '--image=rancher/mirrored-library-busybox:1.37.0', '--image-pull-policy=Never', '--restart=Never', '--rm', '-i', '--quiet', '--command', '--', 'sh', '-c', 'nc -z -w 2 order-service-api.shopflow 3000 && echo connected || echo "BLOCKED (timeout)"'], { allowFail: true });
    return r.out || r.err.slice(0, 60);
  };
  console.table([
    { from: 'api-gateway', to: 'order-service-api:3000', expected: 'allowed', result: tcp('deploy/api-gateway', 'order-service-api', 3000) },
    { from: 'order-service-worker', to: 'order-service-api:3000', expected: 'denied', result: tcp('deploy/order-service-worker', 'order-service-api', 3000) },
    { from: 'order-service-api', to: 'api-gateway:80', expected: 'denied', result: tcp('deploy/order-service-api', 'api-gateway', 80) },
    { from: 'order-service-api', to: 'postgres:5432 (→ host)', expected: 'allowed', result: tcp('deploy/order-service-api', 'postgres', 5432) },
    { from: 'order-service-api', to: '1.1.1.1:443 (internet)', expected: 'denied', result: tcp('deploy/order-service-api', '1.1.1.1', 443) },
    { from: 'payment-service-worker', to: 'redis-ratelimit:6379', expected: 'denied', result: tcp('deploy/payment-service-worker', 'redis-ratelimit', 6379) },
    { from: 'a pod in namespace default', to: 'order-service-api.shopflow:3000', expected: 'denied', result: outside() },
  ]);

  // ---- 4
  console.log('\n4. RBAC: kubectl auth can-i --as=<service account>');
  const can = (sa, verb, res, ns = 'shopflow') => kubectl(['auth', 'can-i', verb, res, '-n', ns, `--as=system:serviceaccount:${sa}`], { allowFail: true }).out;
  console.table([
    { 'service account': 'shopflow:order-service', question: 'list pods in shopflow', answer: can('shopflow:order-service', 'list', 'pods') },
    { 'service account': 'shopflow:order-service', question: 'get secrets in shopflow', answer: can('shopflow:order-service', 'get', 'secrets') },
    { 'service account': 'monitoring:prometheus', question: 'list pods in shopflow', answer: can('monitoring:prometheus', 'list', 'pods') },
    { 'service account': 'monitoring:prometheus', question: 'get secrets in shopflow', answer: can('monitoring:prometheus', 'get', 'secrets') },
    { 'service account': 'monitoring:prometheus', question: 'list pods in kube-system', answer: can('monitoring:prometheus', 'list', 'pods', 'kube-system') },
  ]);
  const token = kubectl([...NS, 'exec', 'deploy/order-service-api', '--', 'sh', '-c', 'ls /var/run/secrets/kubernetes.io/serviceaccount 2>&1 || true'], { allowFail: true }).out;
  console.log(`  API token inside an order-service pod: ${/No such file/.test(token) ? 'none (automountServiceAccountToken: false)' : token}`);
} finally {
  pg('start');
  kubectl(['uncordon', 'shopflow-node-1'], { allowFail: true });
  await lab.cleanup();
}
