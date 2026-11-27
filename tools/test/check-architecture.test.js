// Part 5's fitness function had no test until Appendix B; R11/R12 are the rules Appendix B's experiment needed
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = new URL('../..', import.meta.url).pathname;
const run = (root) => {
  try { return { code: 0, out: execFileSync('node', [join(repo, 'tools/check-architecture.js')], { env: { ...process.env, SHOPFLOW_ROOT: root }, encoding: 'utf8' }) }; }
  catch (e) { return { code: e.status, out: e.stdout }; }
};

/** a copy of the real catalog, contracts and init script, plus whatever the test adds */
function fixture({ extraCatalog = '', extraServiceDir = null }) {
  const root = mkdtempSync(join(tmpdir(), 'arch-'));
  mkdirSync(join(root, 'docs/architecture'), { recursive: true });
  const catalog = readFileSync(join(repo, 'docs/architecture/catalog.yaml'), 'utf8').replace('\nservices:\n', `\nservices:\n${extraCatalog}`);
  writeFileSync(join(root, 'docs/architecture/catalog.yaml'), catalog);
  cpSync(join(repo, 'infrastructure/docker/postgres/init'), join(root, 'infrastructure/docker/postgres/init'), { recursive: true });
  cpSync(join(repo, 'services'), join(root, 'services'), { recursive: true, filter: (p) => !p.includes('node_modules') });
  if (extraServiceDir) { mkdirSync(join(root, 'services', extraServiceDir), { recursive: true }); writeFileSync(join(root, 'services', extraServiceDir, 'package.json'), '{}'); }
  return root;
}

test('the real repository passes; the catalogued but unbuilt user-service is a warning', () => {
  const r = run(repo);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /R11 user-service: in the catalog but not built/);
});

test('R11: a services/ directory the catalog does not know fails', () => {
  const r = run(fixture({ extraServiceDir: 'rogue-service' }));
  assert.equal(r.code, 1);
  assert.match(r.out, /R11 services\/rogue-service: not in the catalog/);
});

test('R12: a PostgreSQL database the init script does not create fails', () => {
  const extra = '  loyalty-service:\n    team: checkout\n    context: Loyalty\n    database: { name: loyalty_db, engine: postgresql }\n    processes: [api]\n    syncDependencies: []\n';
  const r = run(fixture({ extraCatalog: extra }));
  assert.equal(r.code, 1);
  assert.match(r.out, /R12 loyalty-service: database loyalty_db is not created/);
});
