import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { SCHEMAS } from './registry.js';
import { checkCompatibility } from './compat.js';

/**
 * schemas.lock.json — the "registry history".
 * For every <type>@<major> it keeps every published REVISION of the schema (minor, additive changes).
 *
 *   verifyLock()  → problems: a schema file changed in a way that breaks compatibility with its
 *                   published revisions, or a new file/revision was not recorded
 *   updateLock()  → records new files and new compatible revisions; REFUSES incompatible ones
 *
 * A breaking change is never a new revision: it is a new major file (<type>.v<N+1>.json).
 */
export const LOCK_URL = new URL('../schemas.lock.json', import.meta.url);

export const readLock = (url = LOCK_URL) => (existsSync(url) ? JSON.parse(readFileSync(url, 'utf8')) : {});

export function modeFor(kind, policies) {
  return kind === 'events' ? policies.eventCompatibility : policies.commandCompatibility;
}

export function verifyLock(policies, lock = readLock(), schemas = SCHEMAS) {
  const problems = [];
  for (const s of schemas) {
    const key = `${s.type}@${s.version}`;
    const entry = lock[key];
    if (!entry) { problems.push(`${key}: not in schemas.lock.json (run: npm run contracts:lock)`); continue; }
    const last = entry.revisions.at(-1);
    if (last.sha256 === s.sha256) continue;
    const violations = checkCompatibility([...entry.revisions.map((r) => r.schema), s.schema], modeFor(s.kind, policies));
    if (violations.length > 0) problems.push(`${key}: change is NOT ${modeFor(s.kind, policies)} — make it a new major version.\n    ${violations.join('\n    ')}`);
    else problems.push(`${key}: compatible change not recorded yet (run: npm run contracts:lock)`);
  }
  return problems;
}

export function updateLock(policies, url = LOCK_URL, schemas = SCHEMAS) {
  const lock = readLock(url);
  const refused = [];
  for (const s of schemas) {
    const key = `${s.type}@${s.version}`;
    const entry = lock[key] ?? { kind: s.kind, revisions: [] };
    if (entry.revisions.at(-1)?.sha256 === s.sha256) continue;
    const violations = entry.revisions.length
      ? checkCompatibility([...entry.revisions.map((r) => r.schema), s.schema], modeFor(s.kind, policies))
      : [];
    if (violations.length) { refused.push({ key, violations }); continue; }
    entry.revisions.push({ revision: entry.revisions.length + 1, sha256: s.sha256, schema: s.schema });
    lock[key] = entry;
  }
  writeFileSync(url, `${JSON.stringify(lock, null, 2)}\n`);
  return refused;
}
