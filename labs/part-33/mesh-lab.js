#!/usr/bin/env node
/**
 * Part 33 lab — a service mesh's data plane, built by hand: Envoy sidecars with mTLS identities on k3s.
 *
 *   setup     namespace mesh-lab, lab CA + one certificate per ServiceAccount (SPIFFE URI SAN), sidecars
 *   overhead  33.1  the same price lookup, direct vs through two sidecars: latency, CPU per 1 000 requests, memory
 *   identity  33.3  who gets through: no certificate, a valid certificate with the wrong identity, a forged header
 *   retries   33.4  app retries (Part 25) × mesh retries during an outage and a partial failure: calls that reach product
 *   outlier   33.4  one bad pod of two: the app's per-dependency breaker vs the mesh's per-pod outlier detection
 *   split     33.4  95/5 weighted split vs a canary pod behind a plain Service (Part 32.8)
 *
 *   node labs/part-33/mesh-lab.js [setup] [overhead] [identity] [retries] [outlier] [split]   (default: all)
 *
 * Needs: k3s (labs/part-32/k3s-lab.sh) and the lab images (labs/part-33/images/build-images.sh).
 * Certificates are generated into a temporary directory, stored only as Kubernetes Secrets and deleted locally:
 * nothing secret is written into the repository.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kubectl, kjson, sleep } from '../support/k8s-lab.js';
import { manifests, NS } from './manifests.js';
import { spiffeId } from './envoy-config.js';

const steps = process.argv.slice(2);
const want = (s) => steps.length === 0 || steps.includes(s);
const n = ['-n', NS];
const results = {};
const show = (title, rows) => { console.log(`\n=== ${title}`); console.table(rows); };

// ---------------------------------------------------------------------------------------------- setup
function issueCertificates(serviceAccounts) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-ca-'));
  const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  try {
    ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt',
      '-days', '1', '-subj', '/O=ShopFlow lab/CN=mesh-lab CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
    for (const sa of serviceAccounts) {
      writeFileSync(join(dir, `${sa}.ext`), [
        `subjectAltName=URI:${spiffeId(NS, sa)}`, 'extendedKeyUsage=serverAuth,clientAuth',
        'keyUsage=critical,digitalSignature', 'basicConstraints=critical,CA:FALSE',
      ].join('\n'));
      ssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${sa}.key`, '-out', `${sa}.csr`, '-subj', `/O=ShopFlow lab/CN=${sa}`);
      // 24 h, like a mesh's short-lived workload certificates (Istio's default is 24 h, rotated automatically)
      ssl('x509', '-req', '-in', `${sa}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-out', `${sa}.crt`, '-extfile', `${sa}.ext`);
      kubectl([...n, 'delete', 'secret', `mesh-identity-${sa}`, '--ignore-not-found']);
      kubectl([...n, 'create', 'secret', 'generic', `mesh-identity-${sa}`,
        `--from-file=ca.crt=${join(dir, 'ca.crt')}`, `--from-file=tls.crt=${join(dir, `${sa}.crt`)}`, `--from-file=tls.key=${join(dir, `${sa}.key`)}`]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });              // the CA key never outlives this function
  }
}

async function setup() {
  kubectl(['delete', 'namespace', NS, '--ignore-not-found', '--wait=true']);
  const objs = manifests();
  kubectl(['apply', '-f', '-'], { input: JSON.stringify(objs[0]) });
  issueCertificates(['order-service', 'product-service', 'reporting-service']);
  kubectl(['apply', '-f', '-'], { input: JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objs.slice(1) }) });
  for (const d of ['product', 'product-canary', 'product-plain', 'caller', 'rogue']) {
    kubectl([...n, 'rollout', 'status', `deploy/${d}`, '--timeout=180s']);
  }
  await sleep(3_000);                                           // Envoy's STRICT_DNS refresh (2 s) sees every pod
  const pods = kjson([...n, 'get', 'pods']).items;
  show('setup: pods', pods.map((p) => ({
    pod: p.metadata.name,
    containers: [...(p.spec.initContainers ?? []), ...p.spec.containers].map((c) => c.name).join('+'),
    ready: p.status.containerStatuses.every((c) => c.ready) && (p.status.initContainerStatuses ?? []).every((c) => c.ready),
    serviceAccount: p.spec.serviceAccountName,
  })));
}

// ---------------------------------------------------------------------------------------------- helpers
const podsOf = (selector) => kjson([...n, 'get', 'pods', '-l', selector]).items
  .filter((p) => !p.metadata.deletionTimestamp).map((p) => ({ name: p.metadata.name, ip: p.status.podIP }));
const execIn = (pod, container, args) => kubectl([...n, 'exec', pod, '-c', container, '--', ...args]);
const nodeIn = (pod, code) => execIn(pod, 'app', ['node', '-e', code]);
const caller = () => podsOf('app=caller')[0].name;
const drive = (opts, pod = caller()) => JSON.parse(execIn(pod, 'app', ['node', '/app/drive.js', JSON.stringify(opts)]));

function productAdmin(pod, path, body) {
  const init = body ? `{ method: 'POST', body: ${JSON.stringify(JSON.stringify(body))} }` : '{}';
  return JSON.parse(nodeIn(pod, `fetch('http://127.0.0.1:8080${path}', ${init}).then((r) => r.text()).then(console.log)`));
}
const setFault = (selector, mode) => podsOf(selector).forEach((p) => productAdmin(p.name, '/admin/mode', mode));
const resetCounts = (selector) => podsOf(selector).forEach((p) => productAdmin(p.name, '/admin/stats?reset=1'));
const productRequests = (selector) => podsOf(selector).reduce((s, p) => s + productAdmin(p.name, '/admin/stats').requests, 0);

/** Envoy counters from the caller sidecar's admin port (shared network namespace → reachable from the app). */
function envoyStats(pod, filter) {
  const text = nodeIn(pod, `fetch('http://127.0.0.1:9901/stats?filter=${encodeURIComponent(filter)}').then((r) => r.text()).then(console.log)`);
  return Object.fromEntries(text.split('\n').filter(Boolean).map((l) => l.split(': ')).map(([k, v]) => [k, Number(v)]));
}

/** cgroup counters of one container: CPU µs used so far, resident memory now (cgroup v2, or v1 as on the lab VM). */
function cgroup(pod, container) {
  const sh = (file) => kubectl([...n, 'exec', pod, '-c', container, '--', 'cat', file], { allowFail: true });
  const v2 = sh('/sys/fs/cgroup/cpu.stat');
  if (v2.code === 0) {
    const mem = sh('/sys/fs/cgroup/memory.stat').out;
    return { cpuUs: Number(/usage_usec (\d+)/.exec(v2.out)[1]), memMiB: +(Number(/^anon (\d+)/m.exec(mem)[1]) / 2 ** 20).toFixed(1) };
  }
  const cpuNs = Number(sh('/sys/fs/cgroup/cpuacct/cpuacct.usage').out);
  const rss = Number(/^total_rss (\d+)/m.exec(sh('/sys/fs/cgroup/memory/memory.stat').out)[1]);
  return { cpuUs: Math.round(cpuNs / 1_000), memMiB: +(rss / 2 ** 20).toFixed(1) };
}

// ---------------------------------------------------------------------------------------------- 33.1 overhead
async function overhead() {
  setFault('app in (product,product-plain)', { failRate: 0, delayMs: 0 });
  const c = caller();
  const meshPods = podsOf('app=product,track=stable').map((p) => p.name);
  const plainPods = podsOf('app=product-plain').map((p) => p.name);
  const idleMem = { callerEnvoy: cgroup(c, 'envoy').memMiB, productEnvoy: cgroup(meshPods[0], 'envoy').memMiB, productApp: cgroup(meshPods[0], 'app').memMiB };
  const paths = {
    direct: { baseUrl: `http://product-plain.${NS}.svc.cluster.local:8080`, pods: plainPods, containers: ['app'] },
    mesh: { baseUrl: 'http://127.0.0.1:15001', pods: meshPods, containers: ['app', 'envoy'] },
  };
  const rows = [];
  for (const rps of [200, 600]) {
    for (const [label, p] of Object.entries(paths)) {
      drive({ baseUrl: p.baseUrl, rps, seconds: 3 });                      // warm-up: connections, JIT
      const sample = () => ({
        callerApp: cgroup(c, 'app').cpuUs, callerEnvoy: label === 'mesh' ? cgroup(c, 'envoy').cpuUs : 0,
        productApps: p.pods.reduce((s, pod) => s + cgroup(pod, 'app').cpuUs, 0),
        productEnvoys: label === 'mesh' ? p.pods.reduce((s, pod) => s + cgroup(pod, 'envoy').cpuUs, 0) : 0,
      });
      const before = sample();
      const r = drive({ baseUrl: p.baseUrl, rps, seconds: 20 });
      const after = sample();
      const per1k = (k) => +(((after[k] - before[k]) / 1_000) / (r.sent / 1_000)).toFixed(1);   // CPU ms per 1 000 requests
      rows.push({
        path: label, rps, achieved: r.achievedRps, ok: r.outcomes['200'] ?? 0, sent: r.sent,
        failed: Object.entries(r.outcomes).filter(([k]) => k !== '200').map(([k, v]) => `${k}×${v}`).join(' ') || '-',
        p50: r.latencyMs.p50, p90: r.latencyMs.p90, p99: r.latencyMs.p99,
        'cpu ms/1k: caller app': per1k('callerApp'), 'caller envoy': per1k('callerEnvoy'),
        'product apps': per1k('productApps'), 'product envoys': per1k('productEnvoys'),
      });
    }
  }
  const loadedMem = { callerEnvoy: cgroup(c, 'envoy').memMiB, productEnvoy: cgroup(meshPods[0], 'envoy').memMiB, productApp: cgroup(meshPods[0], 'app').memMiB };
  show('33.1 overhead (latency ms as seen by the caller app; CPU ms per 1 000 requests)', rows);
  show('33.1 memory (MiB resident, cgroup memory.stat)', [{ when: 'idle', ...idleMem }, { when: 'after load', ...loadedMem }]);
  results.overhead = { rows, idleMem, loadedMem };
}

// ---------------------------------------------------------------------------------------------- 33.3 identity
async function identity() {
  setFault('app=product', { failRate: 0, delayMs: 0 });
  const target = podsOf('app=product,track=stable')[0];
  const rogue = podsOf('app=rogue')[0].name;
  const probe = JSON.parse(execIn(rogue, 'app', ['node', '/app/tls-probe.js', JSON.stringify({
    host: target.ip, port: 8443, ca: '/etc/mesh/ca.crt', cert: '/etc/mesh/tls.crt', key: '/etc/mesh/tls.key',
  })]));
  const rows = [
    { from: 'rogue pod, plain HTTP to the sidecar', result: probe.plaintextToSidecar },
    { from: 'rogue pod, TLS without client certificate', result: probe.tlsWithoutClientCert },
    { from: 'rogue pod, TLS + valid cert (reporting-service)', result: probe.tlsWithClientCert },
    { from: 'rogue pod, straight to the app port 8080', result: probe.appPortDirect },
  ];
  const viaRogueSidecar = drive({ baseUrl: 'http://127.0.0.1:15001', rps: 20, seconds: 1 }, rogue);
  rows.push({ from: 'rogue app via its own sidecar (mTLS ok, identity reporting-service)', result: JSON.stringify(viaRogueSidecar.outcomes) });
  const forged = drive({ baseUrl: 'http://127.0.0.1:15001', rps: 20, seconds: 1, headers: { 'x-forwarded-client-cert': `URI=${spiffeId(NS, 'admin')}` } });
  rows.push({ from: 'caller (order-service) via sidecar, forged x-forwarded-client-cert', result: `${JSON.stringify(forged.outcomes)} app saw ${JSON.stringify(forged.callerSeen)}` });
  const rbac = envoyStats(target.name, 'rbac');
  show('33.3 who gets through to product-service', rows);
  console.log('product sidecar RBAC counters:', rbac);
  results.identity = { rows, rbac };
}

// ---------------------------------------------------------------------------------------------- 33.4 retries
async function retries() {
  const c = caller();
  const variants = [
    { label: 'app: 2 attempts + 10 % budget + breaker (order-service today)', port: 15001, client: {} },
    { label: 'mesh only: Envoy 2 retries (app 1 attempt, breaker)', port: 15002, client: { maxAttempts: 1 } },
    { label: 'both: app as today + Envoy 2 retries', port: 15002, client: {} },
    { label: 'both, no app budget, no breaker (Part 7 client) + Envoy 2 retries', port: 15002, client: { retryBudget: false, breaker: false } },
    { label: 'same + Envoy retry budget (20 %, min 3 concurrent)', port: 15005, client: { retryBudget: false, breaker: false } },
  ];
  const rows = [];
  for (const failRate of [1, 0.3]) {
    setFault('app=product', { failRate, delayMs: 0 });
    for (const v of variants) {
      resetCounts('app=product,track=stable');
      const before = envoyStats(c, 'upstream_rq_retry');
      const r = drive({ baseUrl: `http://127.0.0.1:${v.port}`, rps: 50, seconds: 10, client: v.client });
      const after = envoyStats(c, 'upstream_rq_retry');
      const cluster = v.port === 15005 ? 'product_budget' : 'product_stable';
      const delta = (k) => (after[`cluster.${cluster}.${k}`] ?? 0) - (before[`cluster.${cluster}.${k}`] ?? 0);
      const reached = productRequests('app=product,track=stable');
      rows.push({
        failRate, variant: v.label, calls: r.sent, ok: r.outcomes['200'] ?? 0,
        'requests at product': reached, 'per call': +(reached / r.sent).toFixed(2),
        'app retries': r.client.retries, 'envoy retries': delta('upstream_rq_retry'),
        'envoy budget refused': delta('upstream_rq_retry_overflow'), 'breaker rejected': r.client.circuitOpenRejections,
        p99: r.latencyMs.p99,
      });
    }
  }
  setFault('app=product', { failRate: 0, delayMs: 0 });
  show('33.4 retry amplification (50 calls/s for 10 s; product-service failing)', rows);
  results.retries = rows;
}

// ---------------------------------------------------------------------------------------------- 33.4 outlier
async function outlier() {
  const c = caller();
  const [bad, good] = podsOf('app=product,track=stable');
  const rows = [];
  const runs = [
    { label: 'no outlier detection (app breaker only)', port: 15001 },
    { label: 'Envoy retries to another pod', port: 15002 },
    { label: 'Envoy outlier detection (5 × 5xx → eject 30 s)', port: 15003 },
  ];
  for (const run of runs) {
    setFault('app=product', { failRate: 0, delayMs: 0 });
    productAdmin(bad.name, '/admin/mode', { failRate: 1 });
    const r = drive({ baseUrl: `http://127.0.0.1:${run.port}`, rps: 100, seconds: 20, timeline: true });
    rows.push({
      variant: run.label, calls: r.sent, ok: r.outcomes['200'] ?? 0, 'ok %': +((100 * (r.outcomes['200'] ?? 0)) / r.sent).toFixed(1),
      'breaker rejected': r.client.circuitOpenRejections, 'final circuit': r.client.circuit,
      'ok/total per second': r.okPerSecond.join(' '),
    });
  }
  const ej = envoyStats(c, 'product_outlier.outlier_detection');
  setFault('app=product', { failRate: 0, delayMs: 0 });
  show(`33.4 one of two product pods fails every request (${bad.name}); 100 calls/s for 20 s`, rows);
  console.log('outlier detection counters (caller sidecar):', ej);
  results.outlier = { rows, ejections: ej, badPod: bad.name, goodPod: good.name };
}

// ---------------------------------------------------------------------------------------------- 33.4 split
async function split() {
  const rows = [];
  for (const [canaryFail, label] of [[0, 'healthy canary'], [1, 'broken canary (every request 503)']]) {
    setFault('app=product', { failRate: 0, delayMs: 0 });
    setFault('app=product,track=canary', { failRate: canaryFail });
    for (const [port, how] of [[15004, 'mesh: weighted 95/5'], [15006, 'Service over all pods (2 stable + 1 canary)']]) {
      resetCounts('app=product');
      const r = drive({ baseUrl: `http://127.0.0.1:${port}`, rps: 200, seconds: 10, client: { maxAttempts: 1, breaker: false } });
      const canaryReached = productRequests('app=product,track=canary');
      const allReached = productRequests('app=product');
      rows.push({
        canary: label, routing: how, calls: r.sent,
        'canary share of requests %': +((100 * canaryReached) / allReached).toFixed(1),
        'failed calls': r.sent - (r.outcomes['200'] ?? 0),
      });
    }
  }
  setFault('app=product', { failRate: 0, delayMs: 0 });
  show('33.4 canary by weight vs by pod count (200 calls/s for 10 s, no app retries)', rows);
  results.split = rows;
}

if (want('setup')) await setup();
if (want('overhead')) await overhead();
if (want('identity')) await identity();
if (want('retries')) await retries();
if (want('outlier')) await outlier();
if (want('split')) await split();
if (process.env.RESULTS_FILE) writeFileSync(process.env.RESULTS_FILE, JSON.stringify(results, null, 2));
