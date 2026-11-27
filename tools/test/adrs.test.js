// Part 41 — the ADR check on synthetic records, and on ShopFlow's own
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAdr, checkAdrs } from '../check-adrs.js';

const adr = (status, extra = '') => `# ADR-007: X\n\n- **Status:** ${status}\n\n## Context\n\nc\n\n## Decision\n\nd\n\n## Consequences\n\n- x\n\n## Revisit when\n\n- more than 20 services\n- a feeling\n${extra}`;

test('parse: status, Part, sections, amendments named in one clause, measurable triggers', () => {
  const a = parseAdr('ADR-007-x.md', adr('Accepted — Part 32. Amended by ADR-030 (Part 34) and ADR-036 (Part 40)'));
  assert.equal(a.status, 'Accepted');
  assert.equal(a.part, '32');
  assert.deepEqual(a.amendedBy, ['ADR-030', 'ADR-036']);
  assert.deepEqual([a.has.context, a.has.decision, a.has.consequences, a.has.revisit, a.has.alternatives], [true, true, true, true, false]);
  assert.deepEqual([a.triggers, a.measurableTriggers], [2, 1]);
});

test('an ADR or Part number alone does not make a trigger measurable', () => {
  const a = parseAdr('ADR-007-x.md', adr('Accepted — Part 32').replace('- more than 20 services', '- when ADR-023 changes (Part 27)'));
  assert.equal(a.measurableTriggers, 0);
});

test('ShopFlow\'s ADRs: no gaps, every amendment on both sides, no dangling reference, index fresh', () => {
  const r = checkAdrs();
  assert.deepEqual(r.errors, []);
  assert.equal(r.adrs.length, 37);
  assert.ok(r.indexFresh, 'run node tools/check-adrs.js --write');
});
