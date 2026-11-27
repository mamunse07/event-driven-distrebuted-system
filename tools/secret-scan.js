#!/usr/bin/env node
/**
 * Secret scanner (Part 24.9) — production secrets never in Git. Run in CI on every push (Part 35)
 * and as a pre-commit hook. A finding means: rotate the secret FIRST, then remove it from history.
 *
 *   PRIVATE-KEY   PEM private keys
 *   AWS-KEY       AWS access key ids
 *   SHOPFLOW-TOKEN  our own formats with a real-length random part: cs_… (client secret), rt_… (refresh token), whsec_…
 *   DOTENV        a committed .env file (only .env.example belongs in Git)
 *   ASSIGNMENT    PASSWORD/SECRET/API_KEY/…KEY = <long literal> outside tests and *.example files
 *
 *   node tools/secret-scan.js [dir]        (exit 1 on findings)
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, basename } from 'node:path';

const ROOT = process.argv[2] ?? new URL('..', import.meta.url).pathname;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage']);
const TEXT = /\.(js|mjs|cjs|ts|json|ya?ml|md|sql|sh|env|example|txt|toml|properties)$|^\.env/;
const PLACEHOLDER = /REPLACE|CHANGE_?ME|EXAMPLE|example|placeholder|<[^>]+>|\$\{|dev_pw|test|dummy|x{6,}/;
const RULES = [
  { id: 'PRIVATE-KEY', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/ },
  { id: 'AWS-KEY', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'SHOPFLOW-TOKEN', re: /\b(?:cs|rt)_[A-Za-z0-9_-]{40,}|\bwhsec_[A-Za-z0-9]{24,}/ },
  // a LITERAL value: quoted ('…'/"…") anywhere, or unquoted as the whole rest of an env/yaml line
  { id: 'ASSIGNMENT', re: /\b[A-Z0-9_]*(?:PASSWORD|SECRET|API_KEY|PRIVATE_KEY|ENCRYPTION_KEY|TOKEN)\b\s*[=:]\s*(?:['"]([^'"\s]{16,})['"]|([^\s'"#,(){}]{16,})\s*$)/, generic: true },
];

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

const findings = [];
let scanned = 0;
for await (const file of walk(ROOT)) {
  const name = basename(file);
  const rel = relative(ROOT, file);
  if (/^\.env(\..+)?$/.test(name) && !name.endsWith('.example')) findings.push(`DOTENV  ${rel}`);
  if (!TEXT.test(name) || (await stat(file)).size > 1_000_000) continue;
  scanned += 1;
  const isTestOrExample = /(^|\/)(test|tests|__tests__)\//.test(rel) || name.endsWith('.example');
  const lines = (await readFile(file, 'utf8')).split('\n');
  lines.forEach((line, i) => {
    if (/secret-scan:\s*allow/.test(line)) return;                     // documented false positive, reviewed
    for (const r of RULES) {
      const m = r.re.exec(line);
      if (!m) continue;
      const value = m[1] ?? m[2] ?? m[0];
      if (r.generic && (isTestOrExample || PLACEHOLDER.test(value))) continue;
      findings.push(`${r.id}  ${rel}:${i + 1}  ${line.trim().replace(value, '***').slice(0, 100)}`);
    }
  });
}
if (findings.length) {
  console.error(`✘ ${findings.length} possible secret(s) in ${scanned} files:\n  ${findings.join('\n  ')}`);
  console.error('Rotate first, then remove. A reviewed false positive: "secret-scan: allow" on that line.');
  process.exit(1);
}
console.log(`✔ secret scan: ${scanned} files, nothing found`);
