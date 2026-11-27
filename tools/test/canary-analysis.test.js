// Part 35.5 — tests for tools/canary-analysis.js (the verdict logic; the Prometheus side: labs/part-35/canary-lab.sh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, zScore, queries, analyse } from '../canary-analysis.js';

const m = (nC, eC, pC, nS, eS, pS) => ({ requests: { canary: nC, stable: nS }, errors: { canary: eC, stable: eS }, p99: { canary: pC, stable: pS } });

test('a canary that behaves like stable passes', () => {
  assert.equal(judge(m(1000, 2, 0.05, 2000, 3, 0.048)).verdict, 'pass');
});

test('too little canary traffic is inconclusive, never a pass', () => {
  const r = judge(m(50, 0, 0.01, 2000, 1, 0.01));
  assert.equal(r.verdict, 'inconclusive');
  assert.match(r.reasons[0], /too little traffic/);
});

test('a real error increase fails', () => {
  const r = judge(m(1000, 50, 0.05, 2000, 4, 0.05));
  assert.equal(r.verdict, 'fail');
  assert.match(r.reasons[0], /error ratio 5.00 %/);
});

test('a few unlucky errors on a small sample are not significant', () => {
  // 3 of 220 (1.4 %) vs 1 of 440 (0.2 %): above the 1 % delta, but z ≈ 1.8 < 2.33
  const r = judge(m(220, 3, 0.05, 440, 1, 0.05));
  assert.ok(r.z < 2.33, `z = ${r.z}`);
  assert.equal(r.verdict, 'pass');
});

test('latency: fails only when BOTH the ratio and the absolute difference are exceeded', () => {
  assert.equal(judge(m(1000, 0, 0.012, 2000, 0, 0.006)).verdict, 'pass', '2× but only +6 ms');
  assert.equal(judge(m(1000, 0, 0.30, 2000, 0, 0.05)).verdict, 'fail', '6× and +250 ms');
});

test('the z statistic', () => {
  assert.equal(zScore(0, 100, 0, 100), 0);
  assert.ok(zScore(50, 1000, 4, 2000) > 8);
});

test('the queries compare tracks of ONE service from the RED histogram', () => {
  const q = queries('order-service', '5m');
  assert.match(q.requests, /service="order-service",track=~"stable\|canary"/);
  assert.match(q.errors, /status_class="5xx"/);
  assert.match(q.p99, /histogram_quantile\(0\.99, sum by \(track, le\)/);
});

test('analyse stops at the first failing check', async () => {
  let calls = 0;
  const responses = [m(1000, 1, 0.05, 2000, 2, 0.05), m(1000, 80, 0.05, 2000, 2, 0.05), m(1000, 1, 0.05, 2000, 2, 0.05)];
  const fake = async (url) => {
    const q = decodeURIComponent(new URL(url).searchParams.get('query'));
    const cur = responses[Math.floor(calls++ / 3)];
    const v = q.includes('histogram_quantile') ? cur.p99 : q.includes('5xx') ? cur.errors : cur.requests;
    return { ok: true, json: async () => ({ status: 'success', data: { result: Object.entries(v).map(([track, x]) => ({ metric: { track }, value: [0, String(x)] })) } }) };
  };
  const r = await analyse({ prometheus: 'http://p', service: 's', window: '1m', checks: 3, intervalS: 0, fetchImpl: fake });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.history.length, 2);
});

test('Prometheus unreachable: inconclusive at once — no metrics is never a pass', async () => {
  const down = async () => { throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.9:9090') }); };
  const r = await analyse({ prometheus: 'http://p', service: 's', window: '1m', checks: 5, intervalS: 0, fetchImpl: down, log: () => {} });
  assert.equal(r.verdict, 'inconclusive');
  assert.equal(r.history.length, 1);
  assert.match(r.history[0].reasons[0], /metrics unavailable: connect ECONNREFUSED/);
});

// Part 35.5 — tools/canary.js on the REAL production overlay, rendered by kustomize (skipped without it)
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { candidates, canaryOf } from '../canary.js';

let rendered = null;
try {
  rendered = YAML.parseAllDocuments(execFileSync('kustomize', ['build', new URL('../../infrastructure/k8s/overlays/production', import.meta.url).pathname], { encoding: 'utf8' }))
    .map((d) => d.toJS()).filter(Boolean);
} catch { /* kustomize not installed */ }

test('canary.js: the canary is the release\'s stable Deployment with track=canary and one replica', { skip: !rendered && 'kustomize not on PATH' }, () => {
  const c = canaryOf(rendered, 'order-service-api');
  const stable = rendered.find((d) => d.kind === 'Deployment' && d.metadata.name === 'order-service-api');
  assert.equal(c.metadata.name, 'order-service-api-canary');
  assert.equal(c.spec.replicas, 1);
  assert.equal(c.spec.template.metadata.labels.track, 'canary');
  assert.equal(stable.spec.template.metadata.labels.track, 'stable', 'stable pods are labelled too, for the analysis');
  assert.equal(c.spec.selector.matchLabels.track, 'canary');
  assert.deepEqual(c.spec.template.spec, stable.spec.template.spec, 'same image, probes, resources, volumes');
  assert.throws(() => canaryOf(rendered, 'order-service-worker'), /workers are not canaried/);
});

test('canary.js: only API Deployments whose image changes get a canary', { skip: !rendered && 'kustomize not on PATH' }, () => {
  const live = structuredClone(rendered.filter((d) => d.kind === 'Deployment'));
  assert.deepEqual(candidates(rendered, live), [], 'nothing changed');
  const gw = live.find((d) => d.metadata.name === 'api-gateway');
  gw.spec.template.spec.containers[0].image = 'old@sha256:0';
  const worker = live.find((d) => d.metadata.name === 'order-service-worker');
  worker.spec.template.spec.containers[0].image = 'old@sha256:0';
  assert.deepEqual(candidates(rendered, live), ['api-gateway']);
});
