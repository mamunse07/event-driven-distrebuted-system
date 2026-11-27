// Part 39 — the incident pack hides the cause; kafka-skip skips exactly one record or nothing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPack } from '../incident/pack.js';
import { skipRecord } from '../kafka-skip.js';

const run = {
  scenario: 'poison-reply', what: 'one malformed PaymentSucceeded blocks one partition',
  phases: { baseline: { requests: 10, status: { 202: 10 }, p50Ms: 15, p99Ms: 40 }, fault: { requests: 20, status: { 202: 20 }, p50Ms: 14, p99Ms: 60 }, after: { requests: 5, status: { 202: 5 }, p50Ms: 14, p99Ms: 30 } },
  firstAlertConditionS: { MessagesPoisoned: 22, SagasStuck: 200 },
  timeline: [{ t: 15, what: 'a malformed PaymentSucceeded is published' }, { t: 22, what: 'alert condition true: MessagesPoisoned' }, { t: 75, what: 'on-call: order worker stopped' }],
  samples: [{ t: 0, orders: {} }, { t: 20, orders: { CONFIRMED: 5 }, x: 1 }, { t: 80, orders: { CONFIRMED: 30 }, x: 2 }],
};

test('the pack shows symptoms up to `until` and never the scenario, its description or its steps', () => {
  const md = buildPack({ run, ticket: 'my order is pending', signals: ['x'], until: 60 });
  assert.match(md, /MessagesPoisoned/);
  assert.doesNotMatch(md, /SagasStuck/);                    // after `until`
  assert.doesNotMatch(md, /poison-reply|malformed|on-call/);  // the cause stays out
  assert.match(md, /window 2/);
  assert.doesNotMatch(md, /window 3/);                       // started at 75 > 60
  assert.doesNotMatch(md, /t= 80/);
});

const admin = ({ members = 0, committed = '876' } = {}) => ({
  describeGroups: async () => ({ groups: [{ members: Array.from({ length: members }) }] }),
  fetchOffsets: async () => [{ topic: 't', partitions: [{ partition: 11, offset: committed }] }],
});
const kafka = (commits) => ({ consumer: () => ({ connect: async () => {}, disconnect: async () => {}, commitOffsets: async (o) => { commits.push(...o); } }) });

test('kafka-skip refuses an active group and a group that is not exactly on the record', async () => {
  const commits = [];
  await assert.rejects(skipRecord(kafka(commits), admin({ members: 2 }), { groupId: 'g', topic: 't', partition: 11, offset: '876' }), /active member/);
  await assert.rejects(skipRecord(kafka(commits), admin({ committed: '870' }), { groupId: 'g', topic: 't', partition: 11, offset: '876' }), /not 876/);
  assert.equal(commits.length, 0);
});

test('kafka-skip commits offset + 1 on that partition only', async () => {
  const commits = [];
  const r = await skipRecord(kafka(commits), admin(), { groupId: 'g', topic: 't', partition: 11, offset: '876' });
  assert.deepEqual(commits, [{ topic: 't', partition: 11, offset: '877' }]);
  assert.equal(r.committed, '877');
});
