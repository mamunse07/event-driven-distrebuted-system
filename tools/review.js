#!/usr/bin/env node
/**
 * Part 43.1 — the architecture review's findings register (docs/architecture/review/findings.yaml).
 *
 *   node tools/review.js            findings by severity; exit 1 if the register is malformed
 *   node tools/review.js --json
 *
 * Checked: unique ids F-NN in order; kind and severity from the fixed lists; a number in every "measured" line
 * (a finding is a measurement, not an opinion); every evidence path exists; a launch-blocker has an owner and a
 * done_when; over-/under-engineering findings name a maturity pattern, and those sets equal what tools/maturity.js
 * reports (the review and the maturity model cannot disagree silently).
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { assess } from './maturity.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const KINDS = ['bottleneck', 'risk', 'smell', 'over-engineering', 'under-engineering', 'stale-record'];
export const SEVERITIES = ['launch-blocker', 'high', 'medium', 'low'];
const V2 = ['removes', 'reduces', 'keeps', 'n/a'];

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

export function review({ root = ROOT, file = 'docs/architecture/review/findings.yaml', maturity = assess({ root }) } = {}) {
  const doc = YAML.parse(readFileSync(join(root, file), 'utf8'));
  const errors = [];
  const findings = doc.findings ?? [];
  findings.forEach((f, i) => {
    const at = f.id ?? `#${i + 1}`;
    if (f.id !== `F-${String(i + 1).padStart(2, '0')}`) errors.push(`${at}: ids must run F-01, F-02, … in order (expected F-${String(i + 1).padStart(2, '0')})`);
    if (!KINDS.includes(f.kind)) errors.push(`${at}: kind "${f.kind}" is not one of ${KINDS.join(', ')}`);
    if (!SEVERITIES.includes(f.severity)) errors.push(`${at}: severity "${f.severity}" is not one of ${SEVERITIES.join(', ')}`);
    if (!V2.includes(f.v2)) errors.push(`${at}: v2 must be one of ${V2.join(', ')}`);
    if (!['open', 'done'].includes(f.status)) errors.push(`${at}: status must be open or done`);
    if (!/\d/.test(f.measured ?? '')) errors.push(`${at}: "measured" has no number — a finding is a measurement`);
    for (const k of ['title', 'action', 'owner']) if (!f[k]) errors.push(`${at}: no ${k}`);
    if (f.severity === 'launch-blocker' && !f.done_when) errors.push(`${at}: a launch-blocker needs a verifiable done_when`);
    if (!(f.evidence ?? []).length) errors.push(`${at}: no evidence`);
    for (const e of f.evidence ?? []) if (!existsSync(join(root, e))) errors.push(`${at}: evidence ${e} does not exist`);
    if (/engineering$/.test(f.kind) && !maturity.rows.some((r) => r.id === f.pattern)) errors.push(`${at}: pattern "${f.pattern}" is not in the maturity model`);
  });
  const over = findings.filter((f) => f.kind === 'over-engineering').map((f) => f.pattern);
  const under = findings.filter((f) => f.kind === 'under-engineering').map((f) => f.pattern);
  if (!sameSet(over, maturity.overBuilt)) errors.push(`over-engineering findings (${over.join(', ') || 'none'}) ≠ maturity over-built (${maturity.overBuilt.join(', ') || 'none'})`);
  if (!sameSet(under, maturity.underBuilt)) errors.push(`under-engineering findings (${under.join(', ') || 'none'}) ≠ maturity under-built (${maturity.underBuilt.join(', ') || 'none'})`);
  const open = findings.filter((f) => f.status === 'open');
  return {
    reviewed: doc.reviewed,
    findings,
    errors,
    launchBlockers: open.filter((f) => f.severity === 'launch-blocker').map((f) => f.id),
    bySeverity: Object.fromEntries(SEVERITIES.map((s) => [s, open.filter((f) => f.severity === s).length])),
    byKind: Object.fromEntries(KINDS.map((k) => [k, findings.filter((f) => f.kind === k).length])),
    byV2: Object.fromEntries(V2.map((v) => [v, open.filter((f) => f.v2 === v).length])),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { json: { type: 'boolean', default: false } } });
  const r = review();
  if (values.json) { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors.length ? 1 : 0); }
  console.log(`review of ${r.reviewed}: ${r.findings.length} findings, ${r.findings.length - r.findings.filter((f) => f.status === 'done').length} open\n`);
  for (const s of SEVERITIES) {
    const list = r.findings.filter((f) => f.severity === s && f.status === 'open');
    if (!list.length) continue;
    console.log(s.toUpperCase());
    for (const f of list) console.log(`  ${f.id}  ${f.kind.padEnd(17)} ${f.title}  [V2: ${f.v2}]`);
  }
  const done = r.findings.filter((f) => f.status === 'done');
  if (done.length) console.log(`DONE\n${done.map((f) => `  ${f.id}  ${f.kind.padEnd(17)} ${f.title}`).join('\n')}`);
  console.log(`\nby kind: ${Object.entries(r.byKind).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ')}`);
  console.log(`open findings Version 2 removes ${r.byV2.removes} · reduces ${r.byV2.reduces} · keeps ${r.byV2.keeps}`);
  console.log(`launch blockers: ${r.launchBlockers.join(', ') || 'none'}`);
  for (const e of r.errors) console.log(`  ✗ ${e}`);
  if (!r.errors.length) console.log('✔ register consistent with the maturity model');
  process.exit(r.errors.length ? 1 : 0);
}
