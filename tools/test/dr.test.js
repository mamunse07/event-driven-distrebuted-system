// Part 37 — the DR tools: objectives a mechanism cannot meet, stale evidence, runbooks, and the reconciliation logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDr, loadInputs, seconds } from '../check-dr.js';
import { checkDrRunbooks, checkAlertLinks, anchorsOf } from '../check-runbooks.js';
import { reconcile } from '../dr/reconcile-orders.js';
import { TOPICS } from '../../packages/messaging/src/kafka/topics.js';

const base = () => ({
  catalog: {
    tiers: { 'tier-1': { max_drill_age_days: 90 } }, backup_interval_hours: 24, pitr_window_days: 14,
    stores: [{ id: 'order_db', tier: 'tier-1', scenarios: {
      az: { rpo: '0s', rto: '5m', mechanism: 'multi-az-sync', runbook: 'dr-az-loss', evidence: ['f'] },
      region: { rpo: '24h', rto: '24h', mechanism: 'backup-copy', runbook: 'dr-region-loss', evidence: 'none' },
    } }],
  },
  drills: [{ id: 'f', date: '2026-11-01', environment: 'lab', scenario: 'az', result: 'pass' }],
  services: ['order_db'], runbookAnchors: new Set(['dr-az-loss', 'dr-region-loss']), topics: TOPICS,
  terraform: { backupRetentionDays: 14, dailyBackup: true }, today: new Date('2026-11-27'),
});

test('durations, and "lost" said out loud', () => {
  assert.equal(seconds('5m'), 300);
  assert.equal(seconds('24h'), 86_400);
  assert.equal(seconds('lost'), Infinity);
  assert.throws(() => seconds('soon'), /not a duration/);
});

test('a consistent catalog passes, and reports what was never drilled or only in a lab', () => {
  const r = checkDr(base());
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /order_db\/region: never drilled/.test(w)));
  assert.ok(r.warnings.some((w) => /only lab drills — the RTO 5m is not proven/.test(w)));
});

test('claims the mechanism cannot meet fail: RPO 0 with async, 1h with daily copies, PITR at 0', () => {
  const b = base();
  b.catalog.stores[0].scenarios.az.mechanism = 'multi-az-async';
  b.catalog.stores[0].scenarios.region.rpo = '1h';
  b.catalog.stores[0].scenarios.corrupt = { rpo: '0s', rto: '1h', mechanism: 'pitr', runbook: 'dr-az-loss', evidence: 'none' };
  const e = checkDr(b).errors.join('\n');
  assert.match(e, /asynchronous standby can lose the last commits/);
  assert.match(e, /daily copies: RPO ≥ 24h, not 1h/);
  assert.match(e, /PITR restores to within ~5 minutes/);
});

test('stale or missing evidence, a missing runbook, an uncovered database, Terraform drift fail', () => {
  const b = base();
  b.today = new Date('2027-03-01');                                     // 120 days after the drill
  b.services.push('payment_db');
  b.runbookAnchors.delete('dr-region-loss');
  b.terraform.backupRetentionDays = 7;
  const e = checkDr(b).errors.join('\n');
  assert.match(e, /last drill 120 days ago — tier-1 allows 90/);
  assert.match(e, /payment_db: a database .* without recovery objectives/);
  assert.match(e, /runbook "dr-region-loss" not found/);
  assert.match(e, /pitr_window_days 14 ≠ Terraform backup_retention_days 7/);
});

test('the real catalog, drills, runbooks and Terraform are consistent', () => {
  const r = checkDr({ ...loadInputs(), topics: TOPICS, today: new Date('2026-11-27') });
  assert.deepEqual(r.errors, []);
  assert.equal(r.rows.length, 33);
});

test('runbooks: six parts each; alert links must resolve', () => {
  const good = '## dr-x\n**Trigger:** t\n**Decide:** d\n**Act:**\n1. do\n**Verify:** v\n**Communicate:** c\n**Drilled:** never\n';
  assert.deepEqual(checkDrRunbooks(good).problems, []);
  assert.match(checkDrRunbooks(good.replace('**Verify:** v\n', '')).problems[0], /dr-x: missing \*\*Verify:\*\*/);
  const files = { 'a.yml': 'runbook: r.md#outbox-stuck\nrunbook: r.md#gone', 'r.md': '## outbox-stuck\n' };
  assert.deepEqual(checkAlertLinks(['a.yml'], (f) => files[f]).problems, ['a.yml: r.md#gone — no such heading']);
  assert.ok(anchorsOf('## Sagas overdue').has('sagas-overdue'));
});

test('reconcile: lost orders (with/without the event), sagas behind, money mismatches, outbox to re-send', async () => {
  const q = (rows) => ({ query: async () => ({ rows }) });
  const orders = { query: async (sql) => ({ rows: sql.startsWith('SELECT id') ? [{ id: 'o1', status: 'AWAITING_PAYMENT', total_minor: 100 }, { id: 'o2', status: 'CONFIRMED', total_minor: 200 }]
    : sql.includes('FROM outbox') ? [{ kind: 'event', n: 2 }] : [{ t: new Date() }] }) };
  const payments = q([{ order_id: 'o1', status: 'SUCCEEDED', amount: 100 }, { order_id: 'o2', status: 'SUCCEEDED', amount: 250 },
    { order_id: 'o3', status: 'SUCCEEDED', amount: 300 }, { order_id: 'o4', status: 'SUCCEEDED', amount: 400 }]);
  const inventory = q([{ order_id: 'o3' }, { order_id: 'o5' }]);
  const r = await reconcile({ orders, payments, inventory, events: new Map([['o3', {}]]) });
  assert.deepEqual(r.lost.map((l) => [l.orderId, l.event]), [['o3', true], ['o4', false], ['o5', false]]);
  assert.equal(r.rebuildable, 1);
  assert.deepEqual(r.behind.map((b) => b.orderId), ['o1']);
  assert.deepEqual(r.moneyMismatch, ['o2']);
  assert.deepEqual(r.outboxToResend, { event: 2 });
});
