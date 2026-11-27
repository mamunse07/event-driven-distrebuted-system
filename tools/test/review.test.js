// Part 43 — the review's findings register is measured, evidenced, and agrees with the maturity model
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { review } from '../review.js';

const r = review();

test('every finding: a number in "measured", evidence that exists, launch-blockers with owner and done_when', () => {
  assert.deepEqual(r.errors, []);
  assert.equal(r.findings.length, 17);
});

test('the launch blockers are the three Part 43 names — alert routing, timed recovery, poison replies', () => {
  assert.deepEqual(r.launchBlockers, ['F-01', 'F-02', 'F-03']);
});

test('a disagreement with the maturity model is an error, not a footnote', () => {
  const maturity = { rows: [{ id: 'messaging' }, { id: 'service-boundaries' }, { id: 'delivery-and-platform' }], overBuilt: ['messaging'], underBuilt: [] };
  const bad = review({ maturity });
  assert.ok(bad.errors.some((e) => e.startsWith('over-engineering findings')), bad.errors.join('\n'));
});

test('Version 2 fixes none of the launch blockers — they come first either way', () => {
  const blockers = r.findings.filter((f) => f.severity === 'launch-blocker');
  assert.ok(blockers.every((f) => f.v2 !== 'removes'));
});
