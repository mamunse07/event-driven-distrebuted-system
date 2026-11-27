#!/usr/bin/env node
/**
 * Part 37.5 — runbooks that exist when they are needed:
 *   - every `runbook:` link in infrastructure/observability/*.yml points to a heading that exists (Part 29's
 *     alerts link to docs/ops/runbooks.md#<anchor>)
 *   - every DR runbook (docs/ops/dr-runbooks.md, `## dr-…`) has the six parts: Trigger, Decide, Act, Verify,
 *     Communicate, Drilled — and Act has numbered steps or says why there are none
 *   node tools/check-runbooks.js        (npm run check:runbooks)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PARTS = ['Trigger', 'Decide', 'Act', 'Verify', 'Communicate', 'Drilled'];

/** GitHub-style anchors of a markdown file's headings */
export const anchorsOf = (md) => new Set([...md.matchAll(/^#{1,6} (.+?)\s*$/gm)].map((m) => m[1].toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/ /g, '-')));

export function checkDrRunbooks(md) {
  const problems = [];
  const sections = md.split(/^## /m).slice(1).filter((s) => s.startsWith('dr-'));
  if (!sections.length) problems.push('no ## dr-… sections');
  for (const s of sections) {
    const name = s.split('\n')[0].trim();
    for (const part of PARTS) if (!new RegExp(`^\\*\\*${part}:\\*\\*`, 'm').test(s)) problems.push(`${name}: missing **${part}:**`);
    const act = /\*\*Act:\*\*([\s\S]*?)\n\*\*Verify:\*\*/.exec(s)?.[1] ?? '';
    if (act && !/^\d+\. /m.test(act) && act.trim().length < 40) problems.push(`${name}: Act has no steps`);
  }
  return { problems, count: sections.length };
}

export function checkAlertLinks(alertFiles, read) {
  const problems = [];
  let links = 0;
  for (const f of alertFiles) {
    for (const m of read(f).matchAll(/runbook:\s*(\S+?)#([a-z0-9-]+)/g)) {
      links += 1;
      let target;
      try { target = read(m[1]); } catch { problems.push(`${f}: runbook file ${m[1]} does not exist`); continue; }
      if (!anchorsOf(target).has(m[2])) problems.push(`${f}: ${m[1]}#${m[2]} — no such heading`);
    }
  }
  return { problems, links };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const read = (p) => readFileSync(join(ROOT, p), 'utf8');
  const dir = 'infrastructure/observability';
  const alertFiles = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.yml')).map((f) => `${dir}/${f}`);
  const a = checkAlertLinks(alertFiles, read);
  const d = checkDrRunbooks(read('docs/ops/dr-runbooks.md'));
  for (const p of [...a.problems, ...d.problems]) console.log(`✗ ${p}`);
  const n = a.problems.length + d.problems.length;
  console.log(n ? `✗ runbooks: ${n} problems` : `✔ runbooks: ${a.links} alert links resolve; ${d.count} DR runbooks complete`);
  process.exit(n ? 1 : 0);
}
