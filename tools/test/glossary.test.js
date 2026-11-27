// Appendix D — the glossary is valid and fresh; "first" and "most discussed" are computed from text, not claimed
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGlossary, firstPart, mainPart, readBook } from '../glossary.js';

test('every entry: alphabetical, a Bangla line, a ShopFlow file that uses it, confusables both ways, both Parts set', () => {
  const r = buildGlossary();
  assert.deepEqual(r.errors, []);
  assert.ok(r.terms.length >= 100);
});

test('docs/reference/glossary.md is exactly what the glossary produces', () => {
  assert.equal(readFileSync(new URL('../../docs/reference/glossary.md', import.meta.url), 'utf8'), buildGlossary().text);
});

test('first and most-discussed Part come from the book\'s text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-'));
  writeFileSync(join(dir, 'part-01-intro.md'), 'We will meet the outbox later.');
  writeFileSync(join(dir, 'part-17-outbox.md'), 'outbox outbox outbox: the transactional outbox.');
  writeFileSync(join(dir, 'part-18-idempotency.md'), 'and the outbox again');
  const parts = readBook(dir);
  const t = { term: 'Transactional outbox', match: ['outbox'] };
  assert.equal(firstPart(t, parts), 1);
  assert.equal(mainPart(t, parts), 17);
});
