// Part 40 — the anti-pattern measurements, on ShopFlow itself
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measure } from '../architecture-smells.js';

const r = measure();

test('no service names a table that only another service creates (no shared database)', () => {
  assert.deepEqual(r.crossDb, []);
});

test('synchronous calls: configured = declared, and the longest chain from the edge is 2 hops', () => {
  for (const s of r.sync) assert.deepEqual(s.undeclared, [], `${s.service} calls ${s.undeclared} without declaring it`);
  assert.equal(r.longestSyncChain, 2);
});

test('the only services coupled both ways are the saga\'s command/reply pairs', () => {
  assert.ok(r.events.bothWays.every((p) => p.includes('the saga')), r.events.bothWays.join('; '));
});

test('every declared event consumer names the event in its code; every unconsumed event says why it exists', () => {
  assert.deepEqual(r.events.silentConsumers, []);
  for (const e of r.events.unconsumed) assert.ok(e.justification, `${e.type} has no consumer and no justification`);
});
