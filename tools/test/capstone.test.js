// Appendix C — the EventPass reference answer passes ShopFlow's tools, and the checker tells a weak submission apart
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSubmission } from '../capstone-check.js';

const ref = new URL('../../capstone/eventpass/reference', import.meta.url).pathname;
const copy = () => { const d = mkdtempSync(join(tmpdir(), 'capstone-')); cpSync(ref, d, { recursive: true }); return d; };

test('the reference answer scores 40/40 on the automated half', async () => {
  const r = await checkSubmission(ref);
  assert.deepEqual(r.failed, [], JSON.stringify(r.items, null, 2));
  assert.equal(r.score, 40);
});

test('the reference\'s arithmetic: a 10-minute hold at the on-sale would hold the whole stadium; 4 minutes, 40 %', async () => {
  const r = await checkSubmission(ref);
  assert.equal(r.numbers['seats held at once, 10-min hold (share of the stadium)'], '60000 (100 %)');
  assert.equal(r.numbers['seats held at once, 4-min on-sale hold (share)'], '24000 (40 %)');
});

test('under-building fails: consistency at Level 1 for unique seats and money', async () => {
  const d = copy();
  const f = join(d, 'docs/architecture/maturity.yaml');
  writeFileSync(f, readFileSync(f, 'utf8').replace('system: { built: 3, needed: 3, evidence: [docs/adr/ADR-003', 'system: { built: 1, needed: 3, evidence: [docs/adr/ADR-003'));
  const r = await checkSubmission(d);
  assert.ok(r.failed.includes('maturity'));
});

test('a bare ShopFlow ADR number inside a submission is a dangling reference', async () => {
  const d = copy();
  const f = join(d, 'docs/adr/ADR-004-one-broker-rabbitmq.md');
  writeFileSync(f, `${readFileSync(f, 'utf8')}\nSee also ADR-017.\n`);
  const r = await checkSubmission(d);
  assert.ok(r.failed.includes('adrs'));
});
