#!/usr/bin/env node
/**
 * Part 44 — alternative technologies against ShopFlow's choices (docs/architecture/alternatives.yaml).
 *
 *   node tools/alternatives.js                    the table; exit 1 on errors (stale facts are warnings)
 *   node tools/alternatives.js --today 2027-12-01 what would be stale on that day
 *   node tools/alternatives.js --json
 *
 * Checked: unique ids; every ADR named exists in docs/adr; a number in every choose_when line; a verdict from
 * the fixed list; every fact has an https source and a checked date. Facts about the outside world age: a fact
 * older than max_fact_age_days on --today is reported as STALE (look it up again before relying on it).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const VERDICTS = ['adopted-in-v1', 'adopt-in-v2', 'not-now', 'avoid-here'];
const DAY = 86_400_000;

export function checkAlternatives({ root = ROOT, file = 'docs/architecture/alternatives.yaml', today = new Date() } = {}) {
  const doc = YAML.parse(readFileSync(join(root, file), 'utf8'));
  const adrIds = new Set(readdirSync(join(root, 'docs/adr')).map((f) => /^(ADR-\d{3})/.exec(f)?.[1]).filter(Boolean));
  const errors = [];
  const stale = [];
  const seen = new Set();
  const rows = (doc.alternatives ?? []).map((a) => {
    const at = a.id;
    if (seen.has(a.id)) errors.push(`${at}: duplicate id`);
    seen.add(a.id);
    for (const k of ['technology', 'replaces', 'v1', 'v2', 'cost', 'keeps']) if (!a[k]) errors.push(`${at}: no ${k}`);
    if (!VERDICTS.includes(a.verdict)) errors.push(`${at}: verdict "${a.verdict}" is not one of ${VERDICTS.join(', ')}`);
    if (!(a.adrs ?? []).length) errors.push(`${at}: names no ADR — which decision would this alternative change?`);
    for (const id of a.adrs ?? []) if (!adrIds.has(id)) errors.push(`${at}: ${id} does not exist`);
    if (!(a.choose_when ?? []).length) errors.push(`${at}: no choose_when`);
    for (const t of a.choose_when ?? []) if (!/\d/.test(t.replace(/ADR-\d{3}|Part \d+(\.\d+)?/g, ''))) errors.push(`${at}: choose_when without a number: "${t}"`);
    if (!(a.avoid_when ?? []).length) errors.push(`${at}: no avoid_when`);
    if (!(a.facts ?? []).length) errors.push(`${at}: no facts`);
    for (const f of a.facts ?? []) {
      if (!/^https:\/\//.test(f.source ?? '')) errors.push(`${at}: fact without an https source: "${f.claim}"`);
      const checked = new Date(f.checked);
      if (Number.isNaN(checked.getTime())) { errors.push(`${at}: fact without a checked date: "${f.claim}"`); continue; }
      const age = Math.floor((today - checked) / DAY);
      if (age > doc.max_fact_age_days) stale.push({ id: a.id, claim: f.claim, ageDays: age });
    }
    return { id: a.id, chapter: a.chapter, technology: a.technology, replaces: a.replaces, verdict: a.verdict, facts: (a.facts ?? []).length };
  });
  return { rows, errors, stale, maxAgeDays: doc.max_fact_age_days };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { json: { type: 'boolean', default: false }, today: { type: 'string' } } });
  const r = checkAlternatives({ today: values.today ? new Date(values.today) : new Date() });
  if (values.json) { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors.length ? 1 : 0); }
  console.log(`${'chapter'.padEnd(8)}${'alternative'.padEnd(16)}${'verdict'.padEnd(15)}replaces`);
  for (const x of r.rows) console.log(`${x.chapter.padEnd(8)}${x.id.padEnd(16)}${x.verdict.padEnd(15)}${x.replaces}`);
  const by = Object.fromEntries(VERDICTS.map((v) => [v, r.rows.filter((x) => x.verdict === v).length]));
  console.log(`\n${r.rows.length} alternatives · ${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(' · ')} · facts ${r.rows.reduce((n, x) => n + x.facts, 0)}`);
  for (const s of r.stale) console.log(`  ⚠ STALE (${s.ageDays} d > ${r.maxAgeDays}): ${s.id}: ${s.claim}`);
  for (const e of r.errors) console.log(`  ✗ ${e}`);
  if (!r.errors.length) console.log(`✔ alternatives consistent${r.stale.length ? '' : ', no stale fact'}`);
  process.exit(r.errors.length ? 1 : 0);
}
