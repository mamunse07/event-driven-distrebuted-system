// Appendix E — the version matrix: pins come from the repository, support dates carry sources and age
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildVersions, status } from '../versions.js';

test('every pin is found where support.yaml says, and is the version it was checked for', () => {
  assert.deepEqual(buildVersions().errors, []);
});

test('docs/reference/versions.md is exactly what the sources produce', () => {
  assert.equal(readFileSync(new URL('../../docs/reference/versions.md', import.meta.url), 'utf8'), buildVersions().text);
});

test('on the day of writing: two components past support, EKS 1.34 within 90 days', () => {
  const r = buildVersions();
  assert.deepEqual(r.rows.filter((x) => x.status === 'PAST').map((x) => x.id).sort(), ['lab-jaeger', 'rds-postgres-minor']);
  assert.deepEqual(r.rows.filter((x) => x.status === 'SOON').map((x) => x.id), ['eks']);
});

test('three of four parity groups run another major in the lab — each with a written exception', () => {
  const r = buildVersions();
  assert.deepEqual(r.parity.filter((p) => !p.same).map((p) => p.group).sort(), ['kafka', 'postgres', 'rabbitmq']);
  assert.ok(r.parity.filter((p) => !p.same).every((p) => p.exception));
});

test('a year and a day after the check, every support fact is stale', () => {
  const r = buildVersions({ today: new Date('2027-11-28') });
  assert.equal(r.errors.filter((e) => e.includes('look it up again')).length, r.rows.length);
  assert.equal(status('2026-12-02', new Date('2026-11-27')).status, 'SOON');
});
