#!/usr/bin/env node
/**
 * Appendix C — check a capstone submission with ShopFlow's own tools. A submission is a directory shaped like
 * capstone/eventpass/reference:
 *   capacity.js                          exports capacity() → { name: number|string } (the numbers, first)
 *   docs/architecture/catalog.yaml       ShopFlow's catalog schema   → tools/check-architecture.js (SHOPFLOW_ROOT)
 *   packages/contracts/schemas/…         one schema per event/command (rule R10)
 *   docs/adr/ADR-NNN-*.md + README.md    → tools/check-adrs.js (root)
 *   docs/architecture/maturity.yaml      `extends` ShopFlow's model   → tools/maturity.js (root)
 *   docs/architecture/slos.yaml          ShopFlow's SLO format
 *
 *   node tools/capstone-check.js --dir capstone/eventpass/reference [--json]
 *
 * Scores the AUTOMATED half of the rubric (40 of 100 points, capstone/eventpass/README.md); the other 60 points need
 * a reviewer. Exit 1 when a check that must pass fails.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import YAML from 'yaml';
import { checkAdrs } from './check-adrs.js';
import { assess } from './maturity.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));

export async function checkSubmission(dir) {
  const root = resolve(dir);
  const items = [];
  const add = (id, title, points, ok, detail, required = true) => items.push({ id, title, points: ok ? points : 0, max: points, ok, detail, required });

  // 1. numbers first (10)
  let numbers = {};
  const cap = join(root, 'capacity.js');
  if (existsSync(cap)) {
    try { numbers = (await import(pathToFileURL(cap).href)).capacity(); } catch (e) { numbers = { error: e.message }; }
  }
  const n = Object.keys(numbers).filter((k) => k !== 'error').length;
  add('numbers', 'capacity model with at least 8 derived numbers', 10, n >= 8, existsSync(cap) ? `${n} numbers${numbers.error ? ` (${numbers.error})` : ''}` : 'no capacity.js');

  // 2. architecture rules (10)
  let arch = { code: 1, out: 'no catalog' };
  if (existsSync(join(root, 'docs/architecture/catalog.yaml'))) {
    try { arch = { code: 0, out: execFileSync('node', [join(REPO, 'tools/check-architecture.js')], { env: { ...process.env, SHOPFLOW_ROOT: root }, encoding: 'utf8' }) }; }
    catch (e) { arch = { code: e.status ?? 1, out: e.stdout ?? String(e) }; }
  }
  add('architecture', 'catalog passes ShopFlow\'s architecture rules (R1–R12)', 10, arch.code === 0, arch.out.trim().split('\n').filter((l) => /✔|✘/.test(l)).slice(-3).join(' | '));

  // 3. ADRs (10): consistent, and most revisit triggers measurable
  let adr = null;
  try { adr = checkAdrs({ root }); } catch (e) { adr = { errors: [e.message], warnings: [], adrs: [], indexFresh: false }; }
  const trig = adr.adrs.reduce((s, a) => s + a.triggers, 0);
  const meas = adr.adrs.reduce((s, a) => s + a.measurableTriggers, 0);
  const share = trig ? meas / trig : 0;
  const adrOk = adr.errors.length === 0 && adr.indexFresh && adr.adrs.length >= 5 && share >= 0.8;
  add('adrs', '≥ 5 ADRs, 0 errors, fresh index, ≥ 80 % of revisit triggers with a number', 10, adrOk,
    `${adr.adrs.length} ADRs, ${adr.errors.length} errors, index ${adr.indexFresh ? 'fresh' : 'stale'}, triggers ${meas}/${trig} measurable`);

  // 4. maturity (5): complete, and nothing built below what the numbers need; over-building costs nothing here but is listed
  let mat = null;
  try { mat = assess({ root }); } catch (e) { mat = { errors: [e.message], overBuilt: [], underBuilt: [], rows: [] }; }
  add('maturity', 'every pattern placed on the maturity model, nothing under-built', 5, mat.errors.length === 0 && mat.underBuilt.length === 0,
    `${mat.rows.length} patterns, ${mat.errors.length} errors, over-built: ${mat.overBuilt.join(', ') || 'none'}, under-built: ${mat.underBuilt.join(', ') || 'none'}`);

  // 5. SLOs (5): every product team owns at least one user-journey SLO
  const sloFile = join(root, 'docs/architecture/slos.yaml');
  const catalog = existsSync(join(root, 'docs/architecture/catalog.yaml')) ? YAML.parse(readFileSync(join(root, 'docs/architecture/catalog.yaml'), 'utf8')) : { teams: [] };
  const slos = existsSync(sloFile) ? YAML.parse(readFileSync(sloFile, 'utf8')).slos ?? [] : [];
  const productTeams = (catalog.teams ?? []).filter((t) => t !== 'platform');
  const without = productTeams.filter((t) => !slos.some((s) => s.owner === t));
  add('slos', 'every product team owns a journey SLO', 5, slos.length > 0 && without.length === 0,
    `${slos.length} SLOs; teams without one: ${without.join(', ') || 'none'}`);

  const score = items.reduce((s, i) => s + i.points, 0);
  return { dir: root, items, score, max: items.reduce((s, i) => s + i.max, 0), failed: items.filter((i) => i.required && !i.ok).map((i) => i.id), numbers };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { dir: { type: 'string' }, json: { type: 'boolean', default: false } } });
  if (!values.dir) { console.error('usage: node tools/capstone-check.js --dir <submission>'); process.exit(2); }
  const r = await checkSubmission(values.dir);
  if (values.json) { console.log(JSON.stringify(r, null, 2)); process.exit(r.failed.length ? 1 : 0); }
  for (const i of r.items) console.log(`${i.ok ? '✔' : '✗'} ${`${i.points}/${i.max}`.padEnd(6)} ${i.title}\n         ${i.detail}`);
  console.log(`\nautomated score ${r.score}/${r.max} (the other 60 points: a reviewer, with the rubric in capstone/eventpass/README.md)`);
  process.exit(r.failed.length ? 1 : 0);
}
