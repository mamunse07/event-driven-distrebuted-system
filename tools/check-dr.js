#!/usr/bin/env node
/**
 * Part 37.1 — are ShopFlow's recovery objectives (docs/dr/catalog.yaml) claims that its mechanisms can meet, with
 * a runbook and recent evidence? Fails the build on a contradiction; REPORTS what was never drilled.
 *
 *   node tools/check-dr.js [--today YYYY-MM-DD]        (npm run check:dr)
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECONDS = { s: 1, m: 60, h: 3_600, d: 86_400 };

/** '5m' → 300; 'lost' → Infinity (nothing recoverable, said out loud) */
export function seconds(v) {
  if (v === 'lost') return Infinity;
  const m = /^(\d+)([smhd])$/.exec(String(v));
  if (!m) throw new Error(`not a duration: ${v}`);
  return Number(m[1]) * SECONDS[m[2]];
}

/** what each mechanism can deliver — the rules a claim is checked against */
export const MECHANISMS = {
  'multi-az-sync': { rpo: (s) => s === 0 || 'a synchronous standby loses nothing: claim 0s', scenarios: ['az'] },
  'multi-az-async': { rpo: (s) => s > 0 || 'an asynchronous standby can lose the last commits (Part 27.6): RPO cannot be 0s', scenarios: ['az'] },
  'replica-set-majority': { rpo: (s) => s === 0 || 'majority writes survive one member: claim 0s', scenarios: ['az'] },
  'kafka-rf3-isr2': { rpo: (s) => s === 0 || 'acks=all with min.insync 2 survives one broker: claim 0s', scenarios: ['az'] },
  'quorum-queues': { rpo: (s) => s === 0 || 'quorum queues survive a minority: claim 0s', scenarios: ['az'] },
  pitr: { rpo: (s, c) => s >= 300 || `PITR restores to within ~5 minutes (RDS LatestRestorableTime): RPO ≥ 5m, not ${c.rpo}`, scenarios: ['corrupt'] },
  'backup-copy': { rpo: (s, c, cat) => s >= cat.backup_interval_hours * 3_600 || `daily copies: RPO ≥ ${cat.backup_interval_hours}h, not ${c.rpo}`, scenarios: ['region', 'corrupt'] },
  'atlas-backup': { rpo: (s) => s > 0 || 'a backup is never 0s', scenarios: ['corrupt', 'region'] },
  rebuild: { rpo: () => true, scenarios: ['corrupt', 'region'] },
  'cache-fail-open': { rpo: () => true, scenarios: ['az', 'region'] },
  none: { rpo: (s) => s === Infinity || 'no mechanism: say "lost"', scenarios: ['corrupt', 'region'] },
};

export function checkDr({ catalog, drills, services, runbookAnchors, topics, terraform, today = new Date() }) {
  const errors = [];
  const warnings = [];
  const rows = [];
  const byId = new Map(drills.map((d) => [d.id, d]));
  const ids = new Set(catalog.stores.map((s) => s.id));
  for (const db of services) if (!ids.has(db)) errors.push(`${db}: a database of docs/architecture/catalog.yaml without recovery objectives`);
  if (terraform.backupRetentionDays !== catalog.pitr_window_days) errors.push(`pitr_window_days ${catalog.pitr_window_days} ≠ Terraform backup_retention_days ${terraform.backupRetentionDays}`);
  if (!terraform.dailyBackup) errors.push('modules/backup is not daily any more: backup_interval_hours is wrong');

  for (const store of catalog.stores) {
    const tier = catalog.tiers[store.tier];
    if (!tier) { errors.push(`${store.id}: unknown tier ${store.tier}`); continue; }
    for (const [scenario, c] of Object.entries(store.scenarios)) {
      const where = `${store.id}/${scenario}`;
      const mech = MECHANISMS[c.mechanism];
      let rpo;
      try { rpo = seconds(c.rpo); seconds(c.rto); } catch (e) { errors.push(`${where}: ${e.message}`); continue; }
      if (!mech) { errors.push(`${where}: unknown mechanism ${c.mechanism}`); continue; }
      if (!mech.scenarios.includes(scenario)) errors.push(`${where}: ${c.mechanism} does not protect against "${scenario}"`);
      const ok = mech.rpo(rpo, c, catalog);
      if (ok !== true) errors.push(`${where}: ${ok}`);
      if (!runbookAnchors.has(c.runbook)) errors.push(`${where}: runbook "${c.runbook}" not found in docs/ops/dr-runbooks.md`);
      if (c.mechanism === 'kafka-rf3-isr2') {
        const weak = Object.entries(topics).filter(([, t]) => t.replicationFactor < 3 || t.minInsyncReplicas < 2).map(([n]) => n);
        if (weak.length) errors.push(`${where}: topics below RF 3 / min.insync 2: ${weak.join(', ')}`);
      }
      let status;
      if (c.evidence === 'none' || !c.evidence?.length) {
        status = 'never drilled';
        warnings.push(`${where}: never drilled (tier ${store.tier})`);
      } else {
        const ev = c.evidence.map((id) => byId.get(id));
        for (const [i, d] of ev.entries()) {
          if (!d) { errors.push(`${where}: evidence ${c.evidence[i]} is not in drills.json`); continue; }
          if (d.result !== 'pass') errors.push(`${where}: drill ${d.id} did not pass`);
          if (d.scenario !== scenario) errors.push(`${where}: drill ${d.id} is a "${d.scenario}" drill`);
        }
        const valid = ev.filter(Boolean);
        const newest = valid.map((d) => new Date(d.date)).sort((a, b) => b - a)[0];
        const age = newest ? Math.floor((today - newest) / 86_400_000) : Infinity;
        if (age > tier.max_drill_age_days) errors.push(`${where}: last drill ${age} days ago — ${store.tier} allows ${tier.max_drill_age_days}`);
        const proven = valid.some((d) => d.environment !== 'lab');
        status = proven ? `time proven (${age} d)` : `mechanism proven in lab (${age} d), time not`;
        if (!proven) warnings.push(`${where}: only lab drills — the RTO ${c.rto} is not proven`);
      }
      rows.push({ store: store.id, tier: store.tier, scenario, rpo: c.rpo, rto: c.rto, mechanism: c.mechanism, status });
    }
  }
  return { errors, warnings, rows };
}

export function loadInputs(root = ROOT) {
  const catalog = YAML.parse(readFileSync(join(root, 'docs/dr/catalog.yaml'), 'utf8'));
  const drills = JSON.parse(readFileSync(join(root, 'docs/dr/drills.json'), 'utf8')).drills;
  const arch = YAML.parse(readFileSync(join(root, 'docs/architecture/catalog.yaml'), 'utf8'));
  const services = Object.values(arch.services).map((s) => s.database?.name).filter(Boolean);
  const runbooks = readFileSync(join(root, 'docs/ops/dr-runbooks.md'), 'utf8');
  const runbookAnchors = new Set([...runbooks.matchAll(/^## ([a-z0-9-]+)\s*$/gm)].map((m) => m[1]));
  const tfVars = readFileSync(join(root, 'infrastructure/terraform/modules/data-stores/variables.tf'), 'utf8');
  const retention = /variable "backup_retention_days" \{[^}]*default\s*=\s*(\d+)/s.exec(tfVars);
  const backupTf = readFileSync(join(root, 'infrastructure/terraform/modules/backup/main.tf'), 'utf8');
  return {
    catalog, drills, services, runbookAnchors,
    terraform: { backupRetentionDays: retention ? Number(retention[1]) : null, dailyBackup: /schedule\s*=\s*"cron\(\d+ \d+ \* \* \? \*\)"/.test(backupTf) },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const i = process.argv.indexOf('--today');
  const today = i > 0 ? new Date(`${process.argv[i + 1]}T00:00:00Z`) : new Date();
  const { TOPICS } = await import('../packages/messaging/src/kafka/topics.js');
  const { errors, warnings, rows } = checkDr({ ...loadInputs(), topics: TOPICS, today });
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`${pad('store/scenario', 24)}${pad('tier', 8)}${pad('RPO', 6)}${pad('RTO', 6)}${pad('mechanism', 22)}evidence`);
  for (const r of rows) console.log(`${pad(`${r.store}/${r.scenario}`, 24)}${pad(r.tier, 8)}${pad(r.rpo, 6)}${pad(r.rto, 6)}${pad(r.mechanism, 22)}${r.status}`);
  const never = rows.filter((r) => r.status === 'never drilled').length;
  const lab = rows.filter((r) => r.status.startsWith('mechanism')).length;
  console.log(`\n${rows.length} objectives: ${rows.length - never - lab} time-proven, ${lab} proven in a lab only, ${never} never drilled`);
  for (const e of errors) console.log(`✗ ${e}`);
  if (process.argv.includes('--verbose')) for (const w of warnings) console.log(`⚠ ${w}`);
  console.log(errors.length ? `✗ dr check: ${errors.length} problems` : '✔ dr check: every claim is one its mechanism can meet');
  process.exit(errors.length ? 1 : 0);
}
