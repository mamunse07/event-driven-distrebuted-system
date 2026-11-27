#!/usr/bin/env node
/**
 * Part 38.10 — does the production fleet fit into PostgreSQL's max_connections, at its WORST moment?
 * The worst moment is "HPA at maxReplicas during a rolling deploy": maxReplicas + maxSurge pods, each with a
 * full pool, plus every migration Job. A pool exhausted inside one pod is a slow request; max_connections
 * exhausted is "FATAL: sorry, too many clients already" for every service on the instance — including the
 * worker that would have drained the backlog.
 *
 *   kustomize build infrastructure/k8s/overlays/production | node tools/check-connection-budget.js -
 *   node tools/check-connection-budget.js <rendered.yaml> [--budget docs/architecture/connection-budget.yaml]
 * Exit 1 when an instance's total exceeds limit_percent of its max_connections.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = new URL('..', import.meta.url).pathname;

export const rdsMaxConnections = ({ memory_gib: gib, os_reserve_percent: reserve = 10, max_connections_measured: measured }) => (
  measured ?? Math.min(Math.floor((gib * 1024 ** 3 * (1 - reserve / 100)) / 9_531_392), 5_000));

/** the service's own default pool size, read from its config schema (DATABASE_POOL_MAX ….default(n)) */
export function defaultPoolMax(service) {
  try {
    const src = readFileSync(`${ROOT}services/${service}/src/config.js`, 'utf8');
    const m = /DATABASE_POOL_MAX:[^\n]*\.default\((\d+)\)/.exec(src);
    return m ? Number(m[1]) : 10;                       // createPool's pg default
  } catch { return 10; }
}

export function checkConnectionBudget(docs, budget, { poolDefault = defaultPoolMax } = {}) {
  const byName = (kind) => docs.filter((d) => d?.kind === kind);
  const hpaMax = new Map(byName('HorizontalPodAutoscaler').map((h) => [h.spec.scaleTargetRef.name, h.spec.maxReplicas]));
  // order-service-api, order-service-worker, order-migrate → order-service
  const serviceOf = (name) => Object.keys(budget.services).find((p) => name.startsWith(p) || name.startsWith(`${p.replace(/-service$/, '')}-`));
  const usesDb = (podSpec) => (podSpec?.containers ?? []).some((c) => (c.env ?? []).some((e) => /^DATABASE_URL(_FILE)?$/.test(e.name)));
  const envOf = (podSpec, n) => (podSpec?.containers ?? []).flatMap((c) => c.env ?? []).find((e) => e.name === n)?.value;
  const rows = [];
  for (const d of byName('Deployment')) {
    const pod = d.spec.template.spec;
    if (!usesDb(pod)) continue;
    const service = serviceOf(d.metadata.name);
    const surge = d.spec.strategy?.rollingUpdate?.maxSurge ?? 1;
    const base = hpaMax.get(d.metadata.name) ?? d.spec.replicas ?? 1;
    const surgePods = typeof surge === 'string' ? Math.ceil((base * Number(surge.replace('%', ''))) / 100) : surge;
    const pool = Number(envOf(pod, 'DATABASE_POOL_MAX') ?? poolDefault(service));
    const pooled = envOf(pod, 'DATABASE_BEHIND_POOLER') === 'true';
    rows.push({ workload: d.metadata.name, database: budget.services[service], pods: base + surgePods, pool, pooled, connections: pooled ? 0 : (base + surgePods) * pool, how: `${hpaMax.has(d.metadata.name) ? 'HPA max' : 'replicas'} ${base} + surge ${surgePods}` });
  }
  for (const j of byName('Job')) {
    if (!usesDb(j.spec.template.spec)) continue;
    rows.push({ workload: j.metadata.name, database: budget.services[serviceOf(j.metadata.name)], pods: 1, pool: 1, pooled: false, connections: 1, how: 'job' });
  }
  const instances = Object.entries(budget.instances).map(([id, inst]) => {
    const max = rdsMaxConnections(inst);
    const used = rows.filter((r) => inst.databases.includes(r.database)).reduce((s, r) => s + r.connections, 0) + budget.reserved_connections;
    const limit = Math.floor((max * budget.limit_percent) / 100);
    return { id, instanceClass: inst.instance_class, maxConnections: max, limit, used, ok: used <= limit, headroom: limit - used };
  });
  const unmapped = rows.filter((r) => !r.database).map((r) => r.workload);
  return { rows, instances, unmapped, ok: instances.every((i) => i.ok) && unmapped.length === 0 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { budget: { type: 'string', default: `${ROOT}docs/architecture/connection-budget.yaml` } } });
  const input = positionals[0] === '-' || !positionals[0] ? readFileSync(0, 'utf8') : readFileSync(positionals[0], 'utf8');
  const docs = YAML.parseAllDocuments(input).map((d) => d.toJS());
  const budget = YAML.parse(readFileSync(values.budget, 'utf8'));
  if (!docs.some((d) => d?.kind === 'Deployment')) { console.error('✗ no Deployment in the input — did the render fail?'); process.exit(1); }
  const r = checkConnectionBudget(docs, budget);
  for (const row of r.rows) console.log(`${row.workload.padEnd(28)}${String(row.database).padEnd(11)}${`${row.pods} pods × ${row.pool}`.padEnd(14)}${String(row.connections).padStart(5)}  ${row.pooled ? 'behind PgBouncer (counted at the pooler)' : row.how}`);
  for (const i of r.instances) console.log(`\n${i.id} (${i.instanceClass}): ${i.used} of ${i.maxConnections} max_connections at the worst moment (incl. ${budget.reserved_connections} reserved) — limit ${budget.limit_percent} % = ${i.limit} → ${i.ok ? `✔ headroom ${i.headroom}` : `✗ over by ${-i.headroom}`}`);
  if (r.unmapped.length) console.log(`✗ workloads with a database but no entry in the budget: ${r.unmapped.join(', ')}`);
  process.exit(r.ok ? 0 : 1);
}
