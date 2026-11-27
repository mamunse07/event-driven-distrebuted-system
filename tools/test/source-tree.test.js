// Appendix B — every directory is described, every source-of-truth claim is checked, the file is fresh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTree } from '../source-tree.js';

const r = buildTree();

test('tree.yaml describes every directory, and every source of truth is used by code that mentions it', () => {
  assert.deepEqual(r.errors, []);
});

test('docs/reference/source-tree.md is exactly what the tree produces (run node tools/source-tree.js)', () => {
  assert.equal(readFileSync(new URL('../../docs/reference/source-tree.md', import.meta.url), 'utf8'), r.text);
});

test('an undocumented directory is an error', () => {
  const files = ['services/order-service/package.json', 'mystery/thing.js'];
  const bad = buildTree({ files });
  assert.ok(bad.errors.includes('mystery/: no description in docs/reference/tree.yaml'), bad.errors.join('\n'));
});
