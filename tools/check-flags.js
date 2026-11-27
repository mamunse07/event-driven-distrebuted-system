#!/usr/bin/env node
/**
 * Part 35.6 — feature flags are code: every flags file in infrastructure/k8s must be valid, and every flag
 * must say who owns it, what kind it is and — for release and experiment flags — when it goes away.
 *
 *   node tools/check-flags.js [--today 2026-11-16]
 *
 * Kinds:  release     temporary: ships unfinished/risky code dark, then 100 %, then the flag is REMOVED
 *         experiment  temporary: A/B — ends with a decision
 *         ops         long-lived kill switch (degrade a feature under load or an outage)
 *         permission  long-lived entitlement (a feature for some customers)
 * Fails on: invalid definitions; missing owner/type/description; a temporary flag without `expires`, expiring
 * more than 120 days ahead, or EXPIRED (flag debt: the old code path must be deleted); flags that exist in one
 * environment's file but not in the base (a typo in an overlay would silently do nothing).
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateFlags } from '../packages/feature-flags/src/file-provider.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPORARY = ['release', 'experiment'];
const MAX_DAYS = 120;

export function checkFlags(files, today) {
  const problems = [];
  const base = files.find((f) => f.path.includes('/base/'));
  for (const { path, config } of files) {
    for (const p of validateFlags(config)) problems.push(`${path}: ${p}`);
    for (const [key, f] of Object.entries(config.flags ?? {})) {
      const at = (m) => problems.push(`${path}: ${key}: ${m}`);
      if (!f.owner) at('owner missing');
      if (!f.description) at('description missing');
      if (![...TEMPORARY, 'ops', 'permission'].includes(f.type)) at('type must be release, experiment, ops or permission');
      if (TEMPORARY.includes(f.type)) {
        if (!f.expires) at(`a ${f.type} flag needs "expires"`);
        else {
          const days = (Date.parse(f.expires) - today.getTime()) / 86_400_000;
          if (Number.isNaN(days)) at(`expires "${f.expires}" is not a date`);
          else if (days < 0) at(`EXPIRED on ${f.expires}: reach 100 % (or 0 %), delete the old code path, then the flag`);
          else if (days > MAX_DAYS) at(`expires more than ${MAX_DAYS} days ahead — a temporary flag is not a configuration option`);
        }
      }
      if (base && config !== base.config && !(key in (base.config.flags ?? {}))) at('not defined in the base flags file');
    }
  }
  return problems;
}

function findFlagFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) findFlagFiles(p, out);
    else if (name === 'feature-flags.json') out.push(p);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--today');
  const today = i > 0 ? new Date(process.argv[i + 1]) : new Date();
  const dir = join(ROOT, 'infrastructure', 'k8s');
  const files = existsSync(dir) ? findFlagFiles(dir).map((p) => ({ path: relative(ROOT, p), config: JSON.parse(readFileSync(p, 'utf8')) })) : [];
  const problems = checkFlags(files, today);
  if (problems.length) {
    problems.forEach((p) => console.error(`✖ ${p}`));
    process.exit(1);
  }
  const flags = new Set(files.flatMap((f) => Object.keys(f.config.flags)));
  console.log(`✔ feature flags: ${files.length} files, ${flags.size} flags, all owned, typed and within their expiry`);
}
