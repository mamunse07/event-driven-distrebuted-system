// Part 42 — the maturity file is complete and its evidence exists
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess } from '../maturity.js';

const r = assess();

test('every pattern: three levels, "when not", numbered triggers for 1→2 and 2→3, evidence that exists', () => {
  assert.deepEqual(r.errors, []);
  assert.equal(r.rows.length, 11);
});

test('nothing is built BELOW what ShopFlow\'s own numbers need (under-building is the dangerous direction)', () => {
  assert.deepEqual(r.underBuilt, []);
});

test('the over-built patterns are the three Part 40 named — a change here must change the book too', () => {
  assert.deepEqual(r.overBuilt.sort(), ['delivery-and-platform', 'messaging', 'service-boundaries']);
});

test('Part 43: Version 2 lands every pattern on the level ShopFlow\'s numbers need — neither over nor under', () => {
  assert.ok(r.rows.every((x) => x.v2 !== null), 'every pattern has a v2 level');
  assert.deepEqual(r.v2OverBuilt, []);
  assert.deepEqual(r.v2UnderBuilt, []);
});
