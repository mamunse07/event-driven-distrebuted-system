#!/usr/bin/env node
/**
 * Record new/changed payload schemas in packages/contracts/schemas.lock.json (Part 14.5).
 * Refuses changes that break the compatibility mode from the catalog — those need a new major file.
 *   node tools/contracts-lock.js            # update
 *   node tools/contracts-lock.js --check    # CI: fail on unrecorded or incompatible changes
 */
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { updateLock, verifyLock } from '@shopflow/contracts';

const { policies } = parse(await readFile(new URL('../docs/architecture/catalog.yaml', import.meta.url), 'utf8'));
if (process.argv.includes('--check')) {
  const problems = verifyLock(policies);
  for (const p of problems) console.log(`✘  ${p}`);
  if (problems.length) process.exit(1);
  console.log('✔  schemas.lock.json is up to date and every change is compatible');
} else {
  const refused = updateLock(policies);
  for (const r of refused) console.log(`✘  ${r.key} refused:\n    ${r.violations.join('\n    ')}`);
  if (refused.length) process.exit(1);
  console.log('✔  schemas.lock.json updated');
}
