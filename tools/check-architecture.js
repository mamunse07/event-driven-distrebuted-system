#!/usr/bin/env node
/**
 * Architecture fitness function: verifies docs/architecture/catalog.yaml
 * against ShopFlow's architecture rules. Run in CI; non-zero exit on violation.
 *
 *   node tools/check-architecture.js [path/to/catalog.yaml]
 *   SHOPFLOW_ROOT=<dir>  repository root for the rules that compare the catalog with the tree (R11, R12; tests)
 */
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = process.env.SHOPFLOW_ROOT ? resolve(process.env.SHOPFLOW_ROOT) : fileURLToPath(new URL('..', import.meta.url));
const file = process.argv[2] ?? join(ROOT, 'docs/architecture/catalog.yaml');
const catalog = parse(await readFile(file, 'utf8'));
const { policies, teams, services, events, commands, topics = {} } = catalog;

const errors = [];
const warnings = [];
const serviceNames = new Set(Object.keys(services));
const consumes = new Map([...serviceNames].map((s) => [s, 0])); // inbound messages per service

// R1 — every service has a known owner team (Conway, Part 1.7)
for (const [name, svc] of Object.entries(services)) {
  if (!teams.includes(svc.team)) errors.push(`R1 ${name}: unknown team "${svc.team}"`);
}

// R2 — database per service: no two services share a database (Part 1.8)
const dbOwner = new Map();
for (const [name, svc] of Object.entries(services)) {
  if (!svc.database) continue;
  const prev = dbOwner.get(svc.database.name);
  if (prev) errors.push(`R2 database "${svc.database.name}" shared by ${prev} and ${name}`);
  dbOwner.set(svc.database.name, name);
}

// R3 — events: single known owner, valid topic name, existing consumers, no self-consumption
const topicKeys = new Map();
for (const [type, ev] of Object.entries(events)) {
  if (!serviceNames.has(ev.owner)) errors.push(`R3 ${type}: unknown owner "${ev.owner}"`);
  if (!new RegExp(policies.topicNamePattern).test(ev.topic)) {
    errors.push(`R3 ${type}: topic "${ev.topic}" does not match ${policies.topicNamePattern}`);
  }
  for (const c of ev.consumers) {
    if (!serviceNames.has(c)) errors.push(`R3 ${type}: unknown consumer "${c}"`);
    if (c === ev.owner) errors.push(`R3 ${type}: ${c} consumes its own event (use in-process logic)`);
    consumes.set(c, (consumes.get(c) ?? 0) + 1);
  }
  if (ev.consumers.length === 0 && !ev.justification) {
    warnings.push(`R3 ${type}: published but has no consumers — remove it or add a justification`);
  }

  // R4 — one partition key per topic, otherwise per-entity ordering breaks (Part 0, 9.3)
  const keys = topicKeys.get(ev.topic) ?? new Set();
  keys.add(ev.key);
  topicKeys.set(ev.topic, keys);

  // R5 — topic owned by exactly one producer service
  const owners = Object.values(events).filter((e) => e.topic === ev.topic).map((e) => e.owner);
  if (new Set(owners).size > 1) errors.push(`R5 topic ${ev.topic} has multiple producers: ${[...new Set(owners)].join(', ')}`);
}
for (const [topic, keys] of topicKeys) {
  if (keys.size > 1) errors.push(`R4 topic ${topic} mixes partition keys: ${[...keys].join(', ')}`);
}

// R9 — Kafka topics (Part 11): every event topic is declared, every declared topic is used,
// and durability settings survive one broker loss (RF ≥ 3, min.insync.replicas = RF − 1 ≥ 2).
for (const topic of topicKeys.keys()) {
  if (!topics[topic]) errors.push(`R9 topic ${topic} is used by events but not declared under topics`);
}
for (const [topic, t] of Object.entries(topics)) {
  if (!topicKeys.has(topic)) errors.push(`R9 topic ${topic} is declared but no event uses it`);
  if (!(t.partitions >= 1)) errors.push(`R9 topic ${topic}: partitions must be ≥ 1`);
  if (t.replicationFactor < 3) errors.push(`R9 topic ${topic}: replicationFactor ${t.replicationFactor} < 3`);
  if (t.minInsyncReplicas < 2 || t.minInsyncReplicas >= t.replicationFactor) {
    errors.push(`R9 topic ${topic}: minInsyncReplicas must be ≥ 2 and < replicationFactor`);
  }
  const piiEvents = Object.values(events).filter((e) => e.topic === topic && e.pii);
  if (piiEvents.length > 0 && !(t.pii && t.retentionDays <= 7)) {
    errors.push(`R9 topic ${topic} carries PII: mark pii: true and keep retentionDays ≤ 7`);
  }
}

// R6 — commands: receiver owns contract and queues; senders exist and differ from receiver
for (const [type, cmd] of Object.entries(commands)) {
  if (!serviceNames.has(cmd.receiver)) errors.push(`R6 ${type}: unknown receiver "${cmd.receiver}"`);
  for (const s of cmd.senders) {
    if (!serviceNames.has(s)) errors.push(`R6 ${type}: unknown sender "${s}"`);
    if (s === cmd.receiver) errors.push(`R6 ${type}: ${s} sends a command to itself`);
  }
  for (const q of cmd.queues) {
    if (!q.startsWith(`${cmd.receiver}.`)) errors.push(`R6 ${type}: queue "${q}" must be named after its owner ${cmd.receiver}`);
  }
  consumes.set(cmd.receiver, (consumes.get(cmd.receiver) ?? 0) + 1);
}

// R7 — any service that consumes messages needs a worker process (scales separately from api)
for (const [name, count] of consumes) {
  if (count > 0 && !services[name].processes.includes('worker')) {
    errors.push(`R7 ${name}: consumes ${count} message type(s) but has no "worker" process`);
  }
}

// R8 — sync dependencies: known, bounded, acyclic (Part 1.6)
for (const [name, svc] of Object.entries(services)) {
  for (const dep of svc.syncDependencies) {
    if (!serviceNames.has(dep)) errors.push(`R8 ${name}: unknown sync dependency "${dep}"`);
  }
  if (svc.syncDependencies.length > policies.maxSyncDependenciesPerService) {
    errors.push(`R8 ${name}: ${svc.syncDependencies.length} sync dependencies (max ${policies.maxSyncDependenciesPerService})`);
  }
}
const visiting = new Set();
const done = new Set();
function visit(node, path) {
  if (done.has(node)) return;
  if (visiting.has(node)) {
    errors.push(`R8 sync dependency cycle: ${[...path, node].join(' → ')}`);
    return;
  }
  visiting.add(node);
  for (const dep of services[node]?.syncDependencies ?? []) visit(dep, [...path, node]);
  visiting.delete(node);
  done.add(node);
}
for (const name of serviceNames) visit(name, []);

// R10 — every message has a payload contract at the version it is produced (Part 14).
// Compatibility of the schema itself is checked by `npm run contracts:check` (lock file).
const schemaDir = new URL(`file://${join(ROOT, 'packages/contracts/schemas')}/`);   // under SHOPFLOW_ROOT (Appendix C)
for (const [kind, messages] of [['events', events], ['commands', commands]]) {
  for (const [type, m] of Object.entries(messages)) {
    const rel = `${kind}/${type}.v${m.version ?? 1}.json`;
    if (!existsSync(new URL(rel, schemaDir))) errors.push(`R10 ${type}: no contract at packages/contracts/schemas/${rel}`);
  }
}

// R11 (Appendix B) — the catalog and the tree agree: a directory under services/ that the catalog does not know
// is an undeclared service (no owner, no database rule, no DR objectives — every other check is blind to it).
// A catalogued service without a directory is allowed (planned), and reported.
const servicesDir = join(ROOT, 'services');
const built = existsSync(servicesDir)
  ? readdirSync(servicesDir).filter((d) => existsSync(join(servicesDir, d, 'package.json')))
  : [];
for (const d of built) if (!serviceNames.has(d)) errors.push(`R11 services/${d}: not in the catalog — declare its team, context, database and processes`);
for (const n of serviceNames) if (!built.includes(n)) warnings.push(`R11 ${n}: in the catalog but not built (no services/${n}/package.json)`);

// R12 (Appendix B) — every PostgreSQL database of the catalog is created by the local init script, with its own
// login role (database per service, Part 6); otherwise the service cannot start in the lab and CI.
const initScript = join(ROOT, 'infrastructure/docker/postgres/init/01-create-service-databases.sh');
if (existsSync(initScript)) {
  const created = new Set([...readFileSync(initScript, 'utf8').matchAll(/^create_service_database\s+\S+\s+(\S+)/gm)].map((m) => m[1]));
  for (const [name, svc] of Object.entries(services)) {
    if (svc.database?.engine === 'postgresql' && !created.has(svc.database.name)) {
      errors.push(`R12 ${name}: database ${svc.database.name} is not created by infrastructure/docker/postgres/init/01-create-service-databases.sh`);
    }
  }
}

// Report
const summary = `${serviceNames.size} services, ${Object.keys(events).length} events, ${Object.keys(commands).length} commands, ${topicKeys.size} topics`;
for (const w of warnings) console.log(`⚠  ${w}`);
for (const e of errors) console.log(`✘  ${e}`);
if (errors.length === 0) {
  console.log(`✔  architecture rules passed (${summary})`);
} else {
  console.log(`\n${errors.length} violation(s) — ${summary}`);
  process.exitCode = 1;
}
