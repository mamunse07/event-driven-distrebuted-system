#!/usr/bin/env node
/**
 * Security fitness function (Part 24) — fails CI on code patterns that have caused real breaches.
 * Scans production code only (services/<name>/src, packages/<name>/src, tools/).
 *
 *   SQL-DYNAMIC   a template literal that looks like SQL and interpolates ${…}      → injection (24.2)
 *   MONGO-WHERE   $where / $function: server-side JavaScript in MongoDB queries    → injection (24.2)
 *   EVAL          eval( / new Function(                                            → code injection
 *   TLS-OFF       rejectUnauthorized: false / NODE_TLS_REJECT_UNAUTHORIZED        → MITM (24.8)
 *   JWT-DECODE    decodeJwt( outside tests: reading claims WITHOUT verifying them → token forgery (24.7)
 *
 * A finding can be accepted ONLY with a reason on the same or the previous line:
 *     // security-ok: SQL-DYNAMIC column names are constants of this module; values are $n parameters
 *
 *   node tools/security-lint.js            (exit 1 on findings)
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
// SQL-DYNAMIC is checked per template literal (they span lines); the others per line.
const SQL = /\b(SELECT\s[\s\S]*\sFROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i;
const RULES = [
  { id: 'MONGO-WHERE', test: (l) => /['"]?\$(where|function)['"]?\s*:/.test(l) },
  { id: 'EVAL', test: (l) => /(?<![.\w])eval\(|new Function\(/.test(l) },
  { id: 'TLS-OFF', test: (l) => /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/.test(l) },
  { id: 'JWT-DECODE', test: (l) => /\bdecodeJwt\(/.test(l) },
];

async function* files(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'test' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.name.endsWith('.js')) yield p;
  }
}
const roots = [];
for (const group of ['services', 'packages']) {
  for (const d of await readdir(join(ROOT, group), { withFileTypes: true })) if (d.isDirectory()) roots.push(join(ROOT, group, d.name, 'src'));
}
roots.push(join(ROOT, 'tools'));

const findings = [];
let scanned = 0;
const accepted = (lines, i, id) => [lines[i] ?? '', lines[i - 1] ?? ''].some((l) => new RegExp(`security-ok:\\s*${id}\\b`).test(l));
for (const root of roots) {
  try { await readdir(root); } catch { continue; }                     // a package without src/
  for await (const file of files(root)) {
    scanned += 1;
    if (file.endsWith('security-lint.js')) continue;                    // the rules themselves
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n');
    for (const m of text.matchAll(/`(?:[^`\\]|\\.)*`/g)) {
      if (!SQL.test(m[0]) || !m[0].includes('${')) continue;
      const i = text.slice(0, m.index).split('\n').length - 1;
      if (!accepted(lines, i, 'SQL-DYNAMIC')) findings.push(`SQL-DYNAMIC  ${relative(ROOT, file)}:${i + 1}  ${lines[i].trim().slice(0, 110)}`);
    }
    lines.forEach((line, i) => {
      for (const rule of RULES) {
        if (!rule.test(line)) continue;
        if (!accepted(lines, i, rule.id)) findings.push(`${rule.id}  ${relative(ROOT, file)}:${i + 1}  ${line.trim().slice(0, 110)}`);
      }
    });
  }
}
if (findings.length) {
  console.error(`✘ ${findings.length} finding(s) in ${scanned} files:\n  ${findings.join('\n  ')}`);
  console.error('Fix it, or accept it with "// security-ok: <RULE> <reason>" on the same or previous line.');
  process.exit(1);
}
console.log(`✔ security lint: ${scanned} files, no findings`);
