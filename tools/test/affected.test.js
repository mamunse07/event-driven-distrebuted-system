// Part 35.2 — tests for tools/affected.js against the REAL workspace graph of this repository.
//   node --test tools/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { affected, loadWorkspaces } from '../affected.js';

const ws = loadWorkspaces();
const run = (...files) => affected(files, ws);

test('a change inside one service affects only that service', () => {
  const r = run('services/payment-service/src/application/process-payment.js');
  assert.deepEqual(r.services, ['payment-service']);
  assert.deepEqual(r.packages, []);
  assert.equal(r.all, false);
});

test('a shared package reaches every service that imports it — and only those', () => {
  const r = run('packages/resilience/src/resilient-client.js');
  assert.deepEqual(r.packages, ['resilience']);
  assert.deepEqual(r.services, ['api-gateway', 'order-service', 'payment-service']);
});

test('dependencies are followed transitively (observability ← messaging ← services)', () => {
  const r = run('packages/observability/src/metrics.js');
  assert.ok(r.packages.includes('messaging') && r.packages.includes('postgres') && r.packages.includes('service-kit'));
  assert.equal(r.services.length, 9, 'every service imports observability, directly or through a package');
});

test('the lockfile, the Dockerfile and the pipeline itself rebuild everything', () => {
  for (const f of ['package-lock.json', 'Dockerfile', '.github/workflows/ci.yml']) {
    const r = run(f);
    assert.equal(r.all, true, f);
    assert.equal(r.services.length, 9, f);
  }
});

test('docs, labs, load scripts and READMEs build nothing', () => {
  const r = run('docs/adr/ADR-031-delivery-pipeline.md', 'labs/part-35/canary-lab.sh', 'load/k6/checkout-stages.js',
    'services/order-service/README.md');
  assert.equal(r.buildNothing, true);
  assert.deepEqual(r.workspaces, []);
});

test('infrastructure changes are flagged, not built', () => {
  const r = run('infrastructure/terraform/modules/network/main.tf', 'infrastructure/k8s/overlays/production/kustomization.yaml',
    'infrastructure/observability/alerts.yml');
  assert.deepEqual([r.terraform, r.manifests, r.slo, r.buildNothing], [true, true, true, true]);
});

test('several changes merge; the result is sorted and has no duplicates', () => {
  const r = run('services/search-service/src/api.js', 'packages/contracts/schemas/order-created.json', 'services/search-service/src/worker.js');
  assert.deepEqual(r.services, ['inventory-service', 'order-service', 'payment-service', 'product-service', 'reporting-service', 'search-service']);
  assert.deepEqual(r.packages, ['contracts']);
});
