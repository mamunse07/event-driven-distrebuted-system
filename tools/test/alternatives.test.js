// Part 44 — alternatives: every trigger has a number, every ADR exists, outside-world facts carry their age
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAlternatives } from '../alternatives.js';

test('the eleven alternatives of the roadmap, consistent, nothing stale on the day of writing', () => {
  const r = checkAlternatives({ today: new Date('2026-11-27') });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.rows.map((x) => x.id), ['grpc', 'graphql', 'nats', 'opensearch', 'clickhouse', 'temporal', 'nginx', 'envoy', 'ecs', 'serverless', 'managed-kafka']);
  assert.deepEqual(r.stale, []);
});

test('a year and a day later every fact is stale — versions, licences and prices must be looked up again', () => {
  const r = checkAlternatives({ today: new Date('2027-11-28') });
  assert.equal(r.stale.length, r.rows.reduce((n, x) => n + x.facts, 0));
});

test('only ECS is adopted by V2; Kafka (managed) is the one alternative V1 already runs', () => {
  const r = checkAlternatives({ today: new Date('2026-11-27') });
  assert.deepEqual(r.rows.filter((x) => x.verdict === 'adopt-in-v2').map((x) => x.id), ['ecs']);
  assert.deepEqual(r.rows.filter((x) => x.verdict === 'adopted-in-v1').map((x) => x.id), ['managed-kafka']);
});
