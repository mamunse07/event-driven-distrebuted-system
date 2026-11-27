#!/usr/bin/env node
/**
 * Part 40 — microservice anti-patterns, MEASURED on ShopFlow's code (not on what the catalog says it is).
 * tools/check-architecture.js checks the DECLARED architecture (docs/architecture/catalog.yaml); this looks at the
 * source and reports where the code and the declaration disagree, and the numbers each anti-pattern is about.
 *
 *   node tools/architecture-smells.js [--since <git ref>] [--json]
 *
 *   size        source lines per service (nano-services) and per package (shared library weight)
 *   shared      packages: dependents, and domain words in their code (shared business logic)
 *   database    SQL in one service naming a table that only ANOTHER service's migrations create (shared database)
 *   sync        *_SERVICE_URL a service is configured with vs catalog syncDependencies; the longest sync chain
 *   events      service pairs coupled both ways through events; events nobody consumes; consumers that ignore an event
 *   lockstep    (--since) services whose code changed vs images whose tag changed (distributed monolith)
 * Exit 0 always: these are measurements for a decision, not rules (rules live in check-architecture.js).
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { affected, loadWorkspaces } from './affected.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// business words as identifiers or names. "order" alone is ambiguous (ORDER BY, "keeps the order"): only Order…,
// orderId-style, and order-/order. names count. "production" is not a product.
const DOMAIN = /\b(?:(?:payment|refund|stock|reservation|reserve|cart|checkout|price|sku|customer)\w*|product(?!ion)\w*)\b/gi;
const ORDER = /\b(?:Order\w*|order[A-Z_]\w*|orders?(?=[-.]\w))/g;

const walk = (dir) => (existsSync(dir) ? readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
}) : []);
const sourceOf = (dir) => walk(join(dir, 'src')).filter((f) => f.endsWith('.js'));
const loc = (files) => files.reduce((n, f) => n + readFileSync(f, 'utf8').split('\n').filter((l) => l.trim() && !l.trim().startsWith('//') && !l.trim().startsWith('*')).length, 0);
const workspaces = (kind) => readdirSync(join(ROOT, kind)).filter((d) => existsSync(join(ROOT, kind, d, 'package.json')));

export function measure({ root = ROOT, since } = {}) {
  const catalog = YAML.parse(readFileSync(join(root, 'docs/architecture/catalog.yaml'), 'utf8'));
  const services = workspaces('services');
  const packages = workspaces('packages');
  const pkgJson = (kind, d) => JSON.parse(readFileSync(join(root, kind, d, 'package.json'), 'utf8'));

  // size
  const size = {
    services: Object.fromEntries(services.map((s) => [s, loc(sourceOf(join(root, 'services', s)))])),
    packages: Object.fromEntries(packages.map((p) => [p, loc(sourceOf(join(root, 'packages', p)))])),
  };
  const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);

  // shared: dependents + domain words per package
  const shared = packages.map((p) => {
    const name = pkgJson('packages', p).name;
    const dependents = services.filter((s) => { const j = pkgJson('services', s); return Object.keys({ ...j.dependencies, ...j.devDependencies }).includes(name); });
    const words = {};
    for (const f of sourceOf(join(root, 'packages', p))) {
      const code = readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');   // code, not comments
      for (const m of [...code.matchAll(DOMAIN), ...code.matchAll(ORDER)]) { const w = m[0].toLowerCase(); words[w] = (words[w] ?? 0) + 1; }
    }
    return { package: p, dependents: dependents.length, of: services.length, loc: size.packages[p], domainWords: Object.values(words).reduce((a, b) => a + b, 0), top: Object.entries(words).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([w, n]) => `${w}×${n}`).join(' ') };
  });

  // database: tables created per service; other services' SQL naming them
  const tablesOf = Object.fromEntries(services.map((s) => {
    const dir = join(root, 'services', s, 'src/adapters/persistence/migrations');
    const ddl = walk(dir).filter((f) => /\.(sql|js)$/.test(f)).map((f) => readFileSync(f, 'utf8')).join('\n');
    return [s, new Set([...ddl.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_]+)/gi)].map((m) => m[1].toLowerCase()))];
  }));
  const crossDb = [];
  for (const s of services) {
    const own = tablesOf[s];
    for (const f of sourceOf(join(root, 'services', s)).filter((x) => !x.includes('/migrations/'))) {
      const sql = readFileSync(f, 'utf8');
      for (const [other, tables] of Object.entries(tablesOf)) {
        if (other === s) continue;
        for (const t of tables) {
          if (own.has(t)) continue;                                     // outbox, processed_messages: every service has its own
          if (new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)\\s+${t}\\b`, 'i').test(sql)) crossDb.push({ service: s, file: f.slice(root.length), table: t, owner: other });
        }
      }
    }
  }

  // sync: configured upstream URLs vs declared syncDependencies
  const sync = services.map((s) => {
    const cfg = join(root, 'services', s, 'src/config.js');
    const keys = existsSync(cfg) ? [...readFileSync(cfg, 'utf8').matchAll(/\b([A-Z]+)_SERVICE_URL\b/g)].map((m) => `${m[1].toLowerCase()}-service`) : [];
    const configured = [...new Set(keys)].filter((k) => k !== `${s}`);
    const declared = catalog.services[s]?.syncDependencies ?? [];
    return { service: s, configured, declared, undeclared: s === 'api-gateway' ? [] : configured.filter((c) => !declared.includes(c) && c !== 'auth-service') };
  });
  const graph = Object.fromEntries(sync.map((x) => [x.service, x.service === 'api-gateway' ? x.configured : x.declared]));
  const depth = (s, seen = new Set()) => (seen.has(s) ? Infinity : 1 + Math.max(0, ...(graph[s] ?? []).filter((d) => d !== 'auth-service' || s === 'api-gateway').map((d) => (graph[d] ? depth(d, new Set([...seen, s])) : 1))));
  const longest = depth('api-gateway') - 1;

  // events: both-way coupling, unconsumed events
  const consumesFrom = {};
  for (const [, ev] of Object.entries(catalog.events)) for (const c of ev.consumers ?? []) (consumesFrom[c] ??= new Set()).add(ev.owner);
  // commands: the receiver depends on its senders' requests; a command one way and a reply event back is request/reply
  const commandPairs = new Set();
  for (const [, cmd] of Object.entries(catalog.commands ?? {})) for (const sender of cmd.senders ?? []) {
    (consumesFrom[cmd.receiver] ??= new Set()).add(sender);
    commandPairs.add([cmd.receiver, sender].sort().join('|'));
  }
  const bothWays = [];
  for (const [a, froms] of Object.entries(consumesFrom)) for (const b of froms) {
    if (a < b && consumesFrom[b]?.has(a)) bothWays.push(`${a} ⇄ ${b}${commandPairs.has([a, b].sort().join('|')) ? ' (commands one way, replies back: the saga)' : ''}`);
  }
  // a declared consumer whose code never names the event type: the catalog (and the event) promise more than is used
  const srcText = Object.fromEntries(services.map((sv) => [sv, sourceOf(join(root, 'services', sv)).map((f) => readFileSync(f, 'utf8')).join('\n')]));
  const silentConsumers = Object.entries(catalog.events).flatMap(([t, e]) => (e.consumers ?? [])
    .filter((c) => srcText[c] !== undefined && !srcText[c].includes(t)).map((c) => ({ type: t, consumer: c })));
  const unconsumed = Object.entries(catalog.events).filter(([, e]) => !(e.consumers ?? []).length).map(([t, e]) => ({ type: t, justification: e.justification ?? null }));

  // lockstep: code changed vs image tags bumped
  let lockstep = null;
  if (since) {
    const files = execSync(`git -C ${root} diff --name-only ${since}`, { encoding: 'utf8' }).split('\n').filter(Boolean);
    const codeChanged = services.filter((s) => files.some((f) => f.startsWith(`services/${s}/src/`)));
    const depsChanged = services.filter((s) => files.includes(`services/${s}/package.json`));
    // through packages (tools/affected.js), without the root lock file — which alone would make "everything" affected
    const viaPackages = affected(files.filter((f) => !/^package(-lock)?\.json$/.test(f) && !/^services\/[^/]+\/package\.json$/.test(f)), loadWorkspaces(root)).services;
    const kustom = execSync(`git -C ${root} diff ${since} -- infrastructure/k8s/overlays/production/kustomization.yaml`, { encoding: 'utf8' });
    const bumped = [...kustom.matchAll(/^\+.*shopflow\/([a-z-]+), .*newTag: "([^"]+)"/gm)].map((m) => m[1]);
    lockstep = { since, codeChanged, viaPackages, depsChanged, imagesBumped: bumped, bumpedWithoutCodeChange: bumped.filter((b) => !viaPackages.includes(b)) };
  }

  return {
    size: { ...size, servicesTotal: total(size.services), packagesTotal: total(size.packages), sharedShare: Number((total(size.packages) / (total(size.packages) + total(size.services))).toFixed(2)) },
    shared, crossDb, sync, longestSyncChain: longest, events: { bothWays, unconsumed, silentConsumers }, lockstep,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { since: { type: 'string' }, json: { type: 'boolean', default: false } } });
  const r = measure({ since: values.since });
  if (values.json) { console.log(JSON.stringify(r, null, 2)); process.exit(0); }
  console.log('SIZE (source lines, no blanks/comments)');
  for (const [s, n] of Object.entries(r.size.services).sort((a, b) => a[1] - b[1])) console.log(`  ${s.padEnd(24)}${String(n).padStart(6)}`);
  console.log(`  services ${r.size.servicesTotal} · packages ${r.size.packagesTotal} → shared code is ${Math.round(r.size.sharedShare * 100)} % of all source`);
  console.log('\nSHARED PACKAGES (dependents · lines · domain words in code)');
  for (const p of r.shared.sort((a, b) => b.dependents - a.dependents)) console.log(`  ${p.package.padEnd(16)}${`${p.dependents}/${p.of}`.padEnd(7)}${String(p.loc).padStart(6)}  ${String(p.domainWords).padStart(4)}  ${p.top}`);
  console.log(`\nDATABASE: ${r.crossDb.length ? '' : 'no service names another service\'s table'}`);
  for (const x of r.crossDb) console.log(`  ✗ ${x.service} → ${x.table} (owned by ${x.owner}) in ${x.file}`);
  console.log('\nSYNC (configured upstream URLs vs catalog)');
  for (const x of r.sync.filter((y) => y.configured.length || y.declared.length)) console.log(`  ${x.service.padEnd(24)}configured [${x.configured.join(', ')}] · declared [${x.declared.join(', ')}]${x.undeclared.length ? `  ✗ undeclared: ${x.undeclared.join(', ')}` : ''}`);
  console.log(`  longest synchronous chain from the edge: ${r.longestSyncChain} hop(s)`);
  console.log('\nEVENTS');
  console.log(`  coupled both ways: ${r.events.bothWays.join(' · ') || 'none'}`);
  for (const e of r.events.silentConsumers) console.log(`  declared consumer never names it: ${e.type} → ${e.consumer}`);
  for (const e of r.events.unconsumed) console.log(`  no consumer: ${e.type}${e.justification ? ` — "${e.justification}"` : '  ✗ no justification'}`);
  if (r.lockstep) {
    console.log(`\nLOCKSTEP (since ${r.lockstep.since})`);
    console.log(`  code changed: ${r.lockstep.codeChanged.join(', ') || 'none'}`);
    console.log(`  affected through changed packages too: ${r.lockstep.viaPackages.join(', ')}`);
    console.log(`  images bumped: ${r.lockstep.imagesBumped.join(', ') || 'none'} → bumped but not affected: ${r.lockstep.bumpedWithoutCodeChange.join(', ') || 'none'}`);
  }
}
