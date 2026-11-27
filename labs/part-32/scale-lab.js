#!/usr/bin/env node
/**
 * Part 32.4 lab — requests, limits and the HorizontalPodAutoscaler under a checkout ramp.
 *
 * k6 drives checkouts through the Ingress: 20/s → ramp to RATE/s over 2 min → hold → back to 20/s.
 * Every 10 s: each HPA's CPU utilisation (of the REQUEST), current/desired replicas, pods Running vs Pending,
 * the node's CPU, and — from k6's own samples — the checkout p95 and error count in that window.
 *
 *   node labs/part-32/scale-lab.js          (RATE=… to change the peak; default 90/s)
 */
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareHost, applyOverlay, waitReady, kubectl, kjson, sleep, ROOT, INGRESS } from '../support/k8s-lab.js';

const K6 = process.env.K6_BIN ?? '/tmp/claude-0/k6dl/k6-v0.57.0-linux-amd64/k6';
const RATE = Number(process.env.RATE ?? 90);
const REQ_CPU = process.env.REQ_CPU;                 // e.g. 100m: patch the two APIs' CPU request (what the HPA divides by)
const NS = ['-n', 'shopflow'];
const dir = mkdtempSync(join(tmpdir(), 'lab32-scale-'));

const lab = await prepareHost({ customers: 4_000 });          // 10 checkouts / customer / 10 min (Part 21)
try {
  applyOverlay();
  await waitReady();
  await lab.seedStock();
  if (REQ_CPU) {
    for (const [d, c] of [['api-gateway', 'api-gateway'], ['order-service-api', 'api']]) {
      kubectl([...NS, 'patch', 'deploy', d, '--type', 'json', '-p', JSON.stringify([{ op: 'replace', path: '/spec/template/spec/containers/0/resources/requests/cpu', value: REQ_CPU }])]);
      kubectl([...NS, 'rollout', 'status', `deploy/${d}`, '--timeout=120s']);
    }
    void 0;
  }
  writeFileSync(join(dir, 'tokens.json'), JSON.stringify(lab.tokens));
  const alloc = kubectl(['describe', 'node']).match(/cpu\s+(\d+m) \((\d+)%\)/);
  console.log(`Peak ${RATE} checkouts/s · CPU request per API pod: ${REQ_CPU ?? '250m'} · HPA target 70 % of the request · node: ${kjson(['get', 'node']).items[0].status.allocatable.cpu} CPU allocatable, ${alloc?.[1]} (${alloc?.[2]} %) already requested`);

  const t0 = Date.now();
  const k6 = spawn(K6, ['run', '--quiet', '--no-summary', '--out', `csv=${join(dir, 'k6.csv')}`, '-e', `BASE_URL=${INGRESS}`, '-e', `TOKENS_FILE=${join(dir, 'tokens.json')}`,
    '-e', `STAGES=10s:20,2m:${RATE},2m:${RATE},30s:20,30s:20`, join(ROOT, 'load/k6/checkout-stages.js')], { stdio: 'ignore' });
  const done = new Promise((r) => k6.on('exit', r));
  let running = true; done.then(() => { running = false; });

  const samples = [];
  while (running) {
    await sleep(10_000);
    const t = Math.round((Date.now() - t0) / 1000);
    const hpa = Object.fromEntries(kjson([...NS, 'get', 'hpa']).items.map((h) => [h.metadata.name, h]));
    const pods = kjson([...NS, 'get', 'pods']).items.filter((p) => !p.metadata.deletionTimestamp);
    const count = (name, phase) => pods.filter((p) => p.metadata.name.startsWith(name) && p.status.phase === phase).length;
    const cpuOf = (h) => h?.status?.currentMetrics?.[0]?.resource?.current?.averageUtilization ?? '—';
    const node = kubectl(['top', 'node', '--no-headers'], { allowFail: true }).out.split(/\s+/);
    samples.push({
      t,
      'gateway cpu %': cpuOf(hpa['api-gateway']),
      'gateway pods (want)': `${count('api-gateway', 'Running')} (${hpa['api-gateway']?.status?.desiredReplicas})`,
      'order API cpu %': cpuOf(hpa['order-service-api']),
      'order API pods (want)': `${count('order-service-api', 'Running')} (${hpa['order-service-api']?.status?.desiredReplicas})`,
      'Pending pods': pods.filter((p) => p.status.phase === 'Pending').length,
      'node CPU': node[2] ?? '—',
    });
  }

  // k6 samples → per-10 s window: arrivals, p95, errors
  const rows = readFileSync(join(dir, 'k6.csv'), 'utf8').split('\n').slice(1).map((l) => l.split(','));
  const head = readFileSync(join(dir, 'k6.csv'), 'utf8').split('\n')[0].split(',');
  const col = (n) => head.indexOf(n);
  const reqs = rows.filter((r) => r[col('metric_name')] === 'http_req_duration').map((r) => ({ ts: Number(r[col('timestamp')]), ms: Number(r[col('metric_value')]), status: r[col('status')] }));
  const start = Math.min(...reqs.map((r) => r.ts));
  for (const s of samples) {
    const win = reqs.filter((r) => r.ts - start >= s.t - 10 && r.ts - start < s.t).sort((a, b) => a.ms - b.ms);
    s['checkouts/s'] = Math.round(win.length / 10);
    s['p95 ms'] = win.length ? Math.round(win[Math.floor(win.length * 0.95)].ms) : '—';
    s['not 202'] = win.filter((r) => r.status !== '202').length;
    const other = {}; for (const r of win.filter((x) => x.status !== '202')) other[r.status] = (other[r.status] ?? 0) + 1;
    s['not 202'] = Object.keys(other).length ? Object.entries(other).map(([k, v]) => `${k}×${v}`).join(' ') : 0;
  }
  console.table(samples);
  const since = (e) => new Date(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp) >= new Date(t0);
  const pending = kjson([...NS, 'get', 'events', '--field-selector', 'reason=FailedScheduling']).items.filter(since).map((e) => e.message);
  if (pending.length) console.log(`  FailedScheduling: "${pending.at(-1).slice(0, 140)}"`);
  const scaled = kjson([...NS, 'get', 'events', '--field-selector', 'reason=SuccessfulRescale']).items.filter(since).map((e) => `${e.involvedObject.name}: ${e.message}`);
  console.log(`  HPA decisions:\n    ${scaled.join('\n    ')}`);
  const top = kubectl([...NS, 'top', 'pods', '--no-headers'], { allowFail: true }).out;
  console.log(`  kubectl top pods (after the ramp):\n    ${top.split('\n').join('\n    ')}`);
  console.log(`  orders: ${JSON.stringify(await lab.ordersByStatus())}`);
  // why the non-202s: what the processes themselves logged
  const reasons = {};
  for (const line of kubectl([...NS, 'logs', '-l', 'app.kubernetes.io/component=api', '--tail=-1', '--max-log-requests=10'], { allowFail: true }).out.split('\n')) {
    let l; try { l = JSON.parse(line); } catch { continue; }
    const key = l.code ? `${l.service}: ${l.code}${l.detail ? ` (${l.detail})` : ''}` : (l.status >= 400 && l.msg === 'edge request' ? `api-gateway: ${l.status} from ${l.upstream ?? 'the edge itself'}` : null);
    if (key) reasons[key] = (reasons[key] ?? 0) + 1;
  }
  console.log(`  logged reasons:\n    ${Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${v}× ${k}`).join('\n    ')}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
  await lab.cleanup();
}
