#!/usr/bin/env node
/**
 * Part 42 — where ShopFlow stands per pattern: built vs needed at its own numbers (docs/architecture/maturity.yaml).
 *
 *   node tools/maturity.js            the matrix; exit 1 if the file is malformed or evidence is missing
 *   node tools/maturity.js --json
 *
 * Part 43: shopflow.v2 is the level Version 2 (ADR-037) targets; reported next to built/needed. V2 must not be
 * below needed (it may not fix one over-build by creating an under-build).
 * Checked: three levels per pattern, at least one "when not", a move-up trigger for 1→2 and 2→3 with a number in
 * each, built/needed in 1..3, every evidence path exists. Reported: over-built (built > needed), under-built
 * (built < needed) — the second is the dangerous one.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export function assess({ root = ROOT, file = 'docs/architecture/maturity.yaml' } = {}) {
  const doc = YAML.parse(readFileSync(join(root, file), 'utf8'));
  // Appendix C: another system reuses ShopFlow's model — `extends` names the file with the levels, `when_not` and
  // triggers; the system's own file gives only scale and, per pattern id, `system: {built, needed, evidence}`.
  if (doc.extends) {
    const base = YAML.parse(readFileSync(join(ROOT, doc.extends), 'utf8'));
    const own = new Map((doc.patterns ?? []).map((p) => [p.id, p]));
    for (const id of own.keys()) if (!base.patterns.some((b) => b.id === id)) throw new Error(`${file}: pattern ${id} is not in ${doc.extends}`);
    doc.patterns = base.patterns.map((b) => ({ ...b, shopflow: own.get(b.id)?.system ?? null }));
  }
  const errors = [];
  const rows = doc.patterns.map((p) => {
    const at = `${p.id}`;
    for (const l of [1, 2, 3]) if (!p.levels?.[l]?.name || !p.levels[l].what || !p.levels[l].cost) errors.push(`${at}: level ${l} needs name, what and cost`);
    if (!(p.when_not ?? []).length) errors.push(`${at}: no "when not"`);
    for (const step of ['1→2', '2→3']) {
      const t = (p.move_up_when ?? []).find((x) => x.startsWith(step));
      if (!t) errors.push(`${at}: no ${step} trigger`);
      else if (!/\d/.test(t.slice(step.length).replace(/ADR-\d{3}|Part \d+(\.\d+)?/g, ''))) errors.push(`${at}: the ${step} trigger has no number`);
    }
    if (!p.shopflow) { errors.push(`${at}: no built/needed for this system`); return { id: p.id, title: p.title, gap: 0, v2Gap: null, v2: null }; }
    const { built, needed, v2, evidence = [] } = p.shopflow;
    if (v2 !== undefined && ![1, 2, 3].includes(v2)) errors.push(`${at}: shopflow.v2 must be 1, 2 or 3`);
    for (const [k, v] of Object.entries({ built, needed })) if (![1, 2, 3].includes(v)) errors.push(`${at}: shopflow.${k} must be 1, 2 or 3`);
    const missing = evidence.filter((e) => !existsSync(join(root, e)));
    for (const m of missing) errors.push(`${at}: evidence ${m} does not exist`);
    if (!evidence.length) errors.push(`${at}: no evidence`);
    return { id: p.id, title: p.title, chapter: p.chapter, built, needed, notes: p.shopflow?.notes ?? null, builtName: p.levels?.[built]?.name, neededName: p.levels?.[needed]?.name, gap: built - needed, v2: v2 ?? null, v2Gap: v2 === undefined ? null : v2 - needed };
  });
  return { scale: doc.scale, rows, errors, overBuilt: rows.filter((r) => r.gap > 0).map((r) => r.id), underBuilt: rows.filter((r) => r.gap < 0).map((r) => r.id),
    v2OverBuilt: rows.filter((r) => r.v2Gap > 0).map((r) => r.id), v2UnderBuilt: rows.filter((r) => r.v2Gap < 0).map((r) => r.id) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { json: { type: 'boolean', default: false } } });
  const r = assess();
  if (values.json) { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors.length ? 1 : 0); }
  console.log(`scale: ${r.scale.orders_per_s_peak} orders/s peak · ${r.scale.orders_per_s_flash_sale}/s flash sale · ${r.scale.teams} team · ${r.scale.platform_people} platform people\n`);
  console.log(`${'pattern'.padEnd(36)}${'built'.padEnd(42)}${'needed at these numbers'.padEnd(42)}`);
  for (const x of r.rows) {
    const mark = x.gap > 0 ? `▲ over by ${x.gap}` : x.gap < 0 ? `▼ UNDER by ${-x.gap}` : '= fits';
    console.log(`${x.title.padEnd(36)}${`${x.built} ${x.builtName}`.padEnd(42)}${`${x.needed} ${x.neededName}`.padEnd(42)}${mark.padEnd(13)}${x.v2 === null ? '' : `V2: ${x.v2}`}`);
    if (x.notes) console.log(`${''.padEnd(36)}↳ ${x.notes}`);
  }
  console.log(`\nover-built: ${r.overBuilt.join(', ') || 'none'} · under-built: ${r.underBuilt.join(', ') || 'none'}`);
  console.log(`Version 2 (ADR-037): over-built ${r.v2OverBuilt.join(', ') || 'none'} · under-built ${r.v2UnderBuilt.join(', ') || 'none'}`);
  for (const e of r.errors) console.log(`  ✗ ${e}`);
  process.exit(r.errors.length ? 1 : 0);
}
