// Appendix A — the project reference is generated from the sources and must be fresh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildReference, humanPath } from '../reference.js';

test('docs/reference/README.md is exactly what the sources produce (run node tools/reference.js)', () => {
  assert.equal(readFileSync(new URL('../../docs/reference/README.md', import.meta.url), 'utf8'), buildReference());
});

test('every catalogued event and command has a schema file (no "missing" in the reference)', () => {
  assert.doesNotMatch(buildReference(), /\*\*missing\*\*/);
});

test('gateway regexes read as paths', () => {
  assert.equal(humanPath(/^\/api\/v1\/orders\/[^/]+(\/timeline)?$/), '/api/v1/orders/{id}[/timeline]');
  assert.equal(humanPath(/^\/api\/v1\/products(\/[^/]+)?$/), '/api/v1/products[/{id}]');
});
