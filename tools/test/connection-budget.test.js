// Part 38.10 — the connection budget at the fleet's worst moment (HPA max + rolling-update surge)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkConnectionBudget, rdsMaxConnections } from '../check-connection-budget.js';

const budget = {
  limit_percent: 80, reserved_connections: 13,
  instances: { core: { instance_class: 'db.m6gd.large', memory_gib: 8, os_reserve_percent: 10, databases: ['order'] } },
  services: { 'order-service': 'order' },
};
const deployment = (name, replicas, env = []) => ({ kind: 'Deployment', metadata: { name }, spec: { replicas, strategy: { rollingUpdate: { maxSurge: 1 } },
  template: { spec: { containers: [{ env: [{ name: 'DATABASE_URL_FILE', value: '/s' }, ...env] }] } } } });
const hpa = (name, max) => ({ kind: 'HorizontalPodAutoscaler', spec: { scaleTargetRef: { name }, maxReplicas: max } });
const pool10 = { poolDefault: () => 10 };

test('RDS default max_connections for 8 GiB, 10 % to the OS', () => {
  assert.equal(rdsMaxConnections(budget.instances.core), 811);
  assert.equal(rdsMaxConnections({ ...budget.instances.core, max_connections_measured: 700 }), 700);
});

test('HPA maxReplicas + surge, not today\'s replicas, is what counts', () => {
  const r = checkConnectionBudget([deployment('order-service-api', 3), hpa('order-service-api', 8)], budget, pool10);
  assert.equal(r.rows[0].pods, 9);
  assert.equal(r.instances[0].used, 9 * 10 + 13);
  assert.ok(r.ok);
});

test('raising maxReplicas to 64 breaks the budget — the change that needs the PgBouncer of ADR-023 first', () => {
  const r = checkConnectionBudget([deployment('order-service-api', 3), hpa('order-service-api', 64)], budget, pool10);
  assert.equal(r.ok, false);
  assert.equal(r.instances[0].used, 65 * 10 + 13);
});

test('a workload behind PgBouncer is counted at the pooler, not per pod; an unmapped one fails', () => {
  const pooled = deployment('order-service-api', 3, [{ name: 'DATABASE_BEHIND_POOLER', value: 'true' }]);
  assert.equal(checkConnectionBudget([pooled, hpa('order-service-api', 64)], budget, pool10).instances[0].used, 13);
  assert.deepEqual(checkConnectionBudget([deployment('search-service-worker', 2)], budget, pool10).unmapped, ['search-service-worker']);
});
