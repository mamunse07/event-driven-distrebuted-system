#!/usr/bin/env node
/**
 * Part 32.1–32.3, 32.7 lab — ShopFlow's checkout path on a single-node k3s, from the lab overlay.
 *
 *   1. apply: migration Jobs, Deployments, StatefulSet — how long until ready
 *   2. 40 checkouts through the Ingress (Traefik) → gateway → order API → saga workers
 *   3. Services and DNS: ClusterIP, headless, the pods behind each name
 *   4. ConfigMap change vs Secret change: who restarts
 *   5. Pod Security "restricted": a root pod is refused
 *   6. StatefulSet + PVC: delete the pod, the data stays; scale up, a new PVC; scale down, the PVC stays
 *   7. Jobs, a CronJob and a DaemonSet: the controllers that run pods differently
 *
 *   labs/part-31/host-infra.sh && infrastructure/k8s/overlays/lab/make-secrets.sh && node labs/part-32/deploy-lab.js
 */
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { prepareHost, applyOverlay, waitReady, kubectl, kjson, timed, sleep, ROOT } from '../support/k8s-lab.js';

const NS = ['-n', 'shopflow'];
const exec = (target, cmd) => kubectl([...NS, 'exec', target, '--', 'sh', '-c', cmd], { allowFail: true }).out;
const age = (iso) => `${Math.round((Date.now() - new Date(iso)) / 1000)} s`;

const lab = await prepareHost();
try {
  // ---- 1
  console.log('1. kubectl kustomize overlays/lab | kubectl apply -f -');
  const t0 = Date.now();
  const applied = applyOverlay().split('\n');
  const kinds = {};
  for (const l of applied) { const k = l.split('/')[0].split('.')[0]; kinds[k] = (kinds[k] ?? 0) + 1; }
  console.log(`  ${applied.length} objects: ${Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join(', ')}`);
  const [, readyS] = await timed(() => waitReady());
  const jobs = kjson([...NS, 'get', 'jobs']).items.map((j) => ({
    job: j.metadata.name, 'succeeded after s': Math.round((new Date(j.status.completionTime) - new Date(j.status.startTime)) / 1000), 'failed attempts': j.status.failed ?? 0,
  }));
  console.table(jobs);
  console.log(`  every Job complete and every Deployment/StatefulSet rolled out ${((Date.now() - t0) / 1000).toFixed(1)} s after apply (wait ${readyS} s)`);
  console.log(kubectl([...NS, 'get', 'deploy,statefulset', '-o', 'custom-columns=KIND:.kind,NAME:.metadata.name,READY:.status.readyReplicas,WANTED:.spec.replicas,IMAGE:.spec.template.spec.containers[0].image']));

  // ---- 2
  await lab.seedStock();
  console.log('\n2. Checkouts: http://<node>/api/v1/orders → Traefik → Service api-gateway → gateway pod → Service order-service-api → …');
  const burst = async () => {
    const statuses = {};
    await Promise.all(Array.from({ length: 40 }, async () => { const s = await lab.checkout(); statuses[s] = (statuses[s] ?? 0) + 1; }));
    return statuses;
  };
  const first = await burst();
  await sleep(2_000);
  const second = await burst();
  let orders = {};
  for (let i = 0; i < 40 && (orders.CONFIRMED ?? 0) < (first[202] ?? 0) + (second[202] ?? 0); i += 1) { await sleep(500); orders = await lab.ordersByStatus(); }
  console.log(`  40 at once, right after "Ready":  HTTP ${JSON.stringify(first)}`);
  console.log(`  40 at once, 2 s later:             HTTP ${JSON.stringify(second)}`);
  console.log(`  orders: ${JSON.stringify(orders)}`);
  const why = kubectl([...NS, 'logs', '-l', 'app.kubernetes.io/name=order-service,app.kubernetes.io/component=api', '--tail=400'], { allowFail: true }).out
    .split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((l) => l?.code);
  const codes = {}; for (const l of why) codes[`${l.code}: ${l.detail}`] = (codes[`${l.code}: ${l.detail}`] ?? 0) + 1;
  if (why.length) console.log(`  order API's reasons for the non-202s: ${JSON.stringify(codes)}`);

  // ---- 3
  console.log('\n3. Services, endpoints, DNS (asked from inside an api-gateway pod)');
  const gw = `deploy/api-gateway`;
  const lookup = (name) => exec(gw, `node -e "require('dns').promises.lookup('${name}',{all:true}).then(a=>console.log(a.map(x=>x.address).join(' ')),e=>console.log(e.code))"`);
  const svc = (name) => kjson([...NS, 'get', 'svc', name]).spec;
  const eps = (name) => kjson([...NS, 'get', 'endpointslices', '-l', `kubernetes.io/service-name=${name}`]).items.flatMap((s) => (s.endpoints ?? []).flatMap((e) => e.addresses)).join(' ');
  console.table(['api-gateway', 'order-service-api', 'redis-ratelimit', 'postgres', 'kafka'].map((name) => ({
    service: name, type: svc(name).clusterIP === 'None' ? 'headless' : `ClusterIP ${svc(name).clusterIP}`,
    'selector': svc(name).selector ? 'pods' : 'none (EndpointSlice by hand)', endpoints: eps(name), 'DNS from a pod': lookup(name),
  })));
  console.log(`  redis-ratelimit-0.redis-ratelimit → ${lookup('redis-ratelimit-0.redis-ratelimit')}   (a StatefulSet pod's own name)`);

  // ---- 4
  console.log('\n4. Change the ConfigMap (LOG_LEVEL) vs change a Secret (secretGenerator → new name)');
  const podsOf = (sel) => kjson([...NS, 'get', 'pods', '-l', sel]).items.filter((p) => !p.metadata.deletionTimestamp).map((p) => p.metadata.name).sort().join(' ');
  const invBefore = podsOf('app.kubernetes.io/name=inventory-service,app.kubernetes.io/component=worker');
  const gwBefore = podsOf('app.kubernetes.io/name=api-gateway');
  kubectl([...NS, 'patch', 'configmap', 'shopflow-common', '--type', 'merge', '-p', '{"data":{"LOG_LEVEL":"debug"}}']);
  // an overlay of the lab overlay that only adds a key to inventory-service's Secret (a rotation, in effect)
  const tmp = join(ROOT, 'infrastructure/k8s/overlays/_lab32-rotation');
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, 'kustomization.yaml'), `resources: [../lab]\nsecretGenerator:\n  - name: inventory-service\n    namespace: shopflow\n    behavior: merge\n    literals: [rotated-at=${Date.now()}]\n`);
  let immutable = '';
  try { applyOverlay(tmp); } catch (err) { immutable = (err.message.match(/The Job "[^"]+" is invalid: spec\.template: [^:]+/) ?? [''])[0]; }
  console.log(`  apply with the finished migration Jobs still there → ${immutable ? `refused: ${immutable.slice(0, 80)}… field is immutable` : 'accepted'}`);
  kubectl([...NS, 'delete', 'jobs', '--all']);                 // what the pipeline does before each release (32.3)
  const tApply = Date.now();
  applyOverlay(tmp);
  rmSync(tmp, { recursive: true, force: true });
  kubectl([...NS, 'rollout', 'status', 'deploy/inventory-service-worker', '--timeout=120s']);
  const rolledS = ((Date.now() - tApply) / 1000).toFixed(1);
  await sleep(2_000);
  console.table([
    { change: 'ConfigMap shopflow-common: LOG_LEVEL=debug', 'pods replaced': `api-gateway: ${podsOf('app.kubernetes.io/name=api-gateway') === gwBefore ? 'no' : 'yes'}`, effect: `a running gateway still has LOG_LEVEL=${exec(gw, 'printenv LOG_LEVEL')} (env is read at start)` },
    { change: 'Secret inventory-service: +1 key', 'pods replaced': `inventory worker: ${podsOf('app.kubernetes.io/name=inventory-service,app.kubernetes.io/component=worker') === invBefore ? 'no' : 'yes'} (rollout ${rolledS} s)`, effect: `the Deployment now mounts ${kjson([...NS, 'get', 'deploy', 'inventory-service-worker']).spec.template.spec.volumes[0].secret.secretName}` },
  ]);
  kubectl([...NS, 'patch', 'configmap', 'shopflow-common', '--type', 'merge', '-p', '{"data":{"LOG_LEVEL":"info"}}']);

  // ---- 5
  console.log('\n5. Pod Security "restricted": a pod that would run as root');
  const rootPod = kubectl([...NS, 'run', 'root-shell', '--image=shopflow/order-service:0.31.0', '--restart=Never', '--overrides', JSON.stringify({ spec: { securityContext: { runAsUser: 0 } } }), '--', 'src/api.js'], { allowFail: true });
  console.log(`  ${(rootPod.err || rootPod.out).replace(/\s+/g, ' ').slice(0, 330)}`);

  // ---- 6
  console.log('\n6. StatefulSet redis-ratelimit: identity and storage');
  const redis = (pod, cmd) => kubectl([...NS, 'exec', pod, '--', 'redis-cli', ...cmd.split(' ')], { allowFail: true }).out;
  const rows6 = [];
  redis('redis-ratelimit-0', 'SET lab:proof written-before-delete');
  const uid0 = kjson([...NS, 'get', 'pod', 'redis-ratelimit-0']).metadata.uid.slice(0, 8);
  kubectl([...NS, 'delete', 'pod', 'redis-ratelimit-0', '--wait=true']);
  kubectl([...NS, 'wait', '--for=condition=Ready', 'pod/redis-ratelimit-0', '--timeout=120s']);
  rows6.push({ step: 'delete pod redis-ratelimit-0', result: `recreated with the SAME name (uid ${uid0}… → ${kjson([...NS, 'get', 'pod', 'redis-ratelimit-0']).metadata.uid.slice(0, 8)}…), GET lab:proof = ${redis('redis-ratelimit-0', 'GET lab:proof')}` });
  kubectl([...NS, 'scale', 'statefulset/redis-ratelimit', '--replicas=2']);
  kubectl([...NS, 'rollout', 'status', 'statefulset/redis-ratelimit', '--timeout=120s']);
  const pvcs = () => kjson([...NS, 'get', 'pvc']).items.map((p) => `${p.metadata.name} (${p.status.phase})`).join(', ');
  rows6.push({ step: 'scale to 2', result: `pods redis-ratelimit-0, -1 · PVCs: ${pvcs()} · GET lab:proof on -1 = "${redis('redis-ratelimit-1', 'GET lab:proof')}" (no replication)` });
  kubectl([...NS, 'scale', 'statefulset/redis-ratelimit', '--replicas=1']);
  for (let i = 0; i < 60 && kubectl([...NS, 'get', 'pod', 'redis-ratelimit-1'], { allowFail: true }).code === 0; i += 1) await sleep(1_000);
  rows6.push({ step: 'scale back to 1', result: `pod -1 gone · PVCs: ${pvcs()}` });
  const pv = kjson(['get', 'pv']).items.find((p) => p.spec.claimRef?.name === 'data-redis-ratelimit-0');
  rows6.push({ step: 'the volume', result: `${pv.spec.storageClassName}, ${pv.spec.capacity.storage}, reclaim ${pv.spec.persistentVolumeReclaimPolicy}, node affinity: ${pv.spec.nodeAffinity?.required?.nodeSelectorTerms?.[0]?.matchExpressions?.[0]?.values?.join(',')}` });
  console.table(rows6);
  kubectl([...NS, 'delete', 'pvc', 'data-redis-ratelimit-1', '--wait=false'], { allowFail: true });

  // ---- 7
  console.log('\n7. Controllers: Job, CronJob, DaemonSet');
  kubectl(['apply', '-f', '-'], { input: `apiVersion: batch/v1
kind: CronJob
metadata: { name: lab-every-minute, namespace: shopflow }
spec:
  schedule: "* * * * *"
  concurrencyPolicy: Forbid
  successfulJobsHistoryLimit: 2
  jobTemplate:
    spec:
      backoffLimit: 0
      template:
        spec:
          restartPolicy: Never
          automountServiceAccountToken: false
          securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: RuntimeDefault } }
          containers:
            - name: tick
              image: rancher/mirrored-library-busybox:1.37.0
              command: ["sh", "-c", "date -u +%H:%M:%S"]
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
` });
  for (let i = 0; i < 130 && kjson([...NS, 'get', 'jobs', '-l', 'batch.kubernetes.io/controller-uid']).items.length === 0; i += 1) await sleep(1_000);
  let cronJobs = [];
  for (let i = 0; i < 60; i += 1) { cronJobs = kjson([...NS, 'get', 'jobs']).items.filter((j) => j.metadata.name.startsWith('lab-every-minute') && j.status.succeeded); if (cronJobs.length) break; await sleep(1_000); }
  const ds = kjson(['-n', 'kube-system', 'get', 'daemonsets']).items;
  console.table([
    ...kjson([...NS, 'get', 'jobs']).items.filter((j) => !j.metadata.name.startsWith('lab-')).map((j) => ({ controller: 'Job', name: j.metadata.name, 'what it did': `ran once to completion (${j.status.succeeded}/${j.spec.completions ?? 1}), finished ${age(j.status.completionTime)} ago, deleted after ttlSecondsAfterFinished=${j.spec.ttlSecondsAfterFinished}` })),
    ...cronJobs.map((j) => ({ controller: 'CronJob → Job', name: j.metadata.name, 'what it did': `created by lab-every-minute, printed ${kubectl([...NS, 'logs', `job/${j.metadata.name}`], { allowFail: true }).out}` })),
    ...ds.map((d) => ({ controller: 'DaemonSet (k3s)', name: `kube-system/${d.metadata.name}`, 'what it did': `${d.status.numberReady}/${d.status.desiredNumberScheduled} pods — one per node` })),
  ]);
} finally {
  await lab.cleanup();
}
