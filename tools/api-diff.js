#!/usr/bin/env node
/**
 * Part 36.1 — breaking-change detection for ShopFlow's HTTP contracts (docs/api/*.openapi.yaml).
 *
 * The question for every change: does a client written against the OLD document still work?
 *   REQUEST side  — the server is the reader, old clients write:  newRequest must accept everything oldRequest allowed
 *   RESPONSE side — clients are the readers, the new server writes: oldResponse must accept everything newResponse may send
 * Both reuse Part 14's `accepts(reader, writer)` (packages/contracts/src/compat.js) — the same rules as for events —
 * plus what a schema comparison cannot see: removed operations, removed response fields and headers, new
 * required parameters, removed success statuses.
 *
 * Verdicts:
 *   breaking  — fails the build. The way out is a new major document (/api/v2), or the contract phase of a
 *               deprecation whose sunset has passed (`x-sunset`, or `x-shopflow-deprecations[].allowsAfterSunset`)
 *   dangerous — reported, does not fail (e.g. a query parameter that is now ignored)
 *   additive  — needs a MINOR bump of info.version;  only wording changed — no bump needed
 *
 *   node tools/api-diff.js diff <old.yaml> <new.yaml> [--today YYYY-MM-DD]
 *   node tools/api-diff.js --base <git-ref> [--today …]          every docs/api/*.openapi.yaml against <git-ref>
 *   node tools/api-diff.js lint <file…> [--today …]              deprecation hygiene only
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { accepts } from '../packages/contracts/src/compat.js';

const METHODS = ['get', 'put', 'post', 'patch', 'delete'];
const ANNOTATIONS = new Set(['description', 'summary', 'example', 'deprecated', 'readOnly', 'writeOnly', 'externalDocs', 'xml']);

/** Inline every local $ref (ShopFlow's documents have no recursive schemas; depth is bounded anyway). */
export function deref(spec) {
  const get = (ref) => ref.slice(2).split('/').reduce((o, k) => o?.[k.replaceAll('~1', '/').replaceAll('~0', '~')], spec);
  const walk = (node, depth = 0) => {
    if (depth > 40) throw new Error('$ref nesting too deep');
    if (Array.isArray(node)) return node.map((n) => walk(n, depth + 1));
    if (!node || typeof node !== 'object') return node;
    if (node.$ref) {
      const target = get(node.$ref);
      if (!target) throw new Error(`unresolved $ref ${node.$ref}`);
      return walk({ ...target, ...Object.fromEntries(Object.entries(node).filter(([k]) => k !== '$ref')) }, depth + 1);
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, depth + 1)]));
  };
  return walk(spec);
}

/** A schema as the compatibility checker should see it: no annotations, no x-* extensions. */
function bare(schema) {
  if (Array.isArray(schema)) return schema.map(bare);
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema)
    .filter(([k]) => !ANNOTATIONS.has(k) && !k.startsWith('x-'))
    .map(([k, v]) => [k, k === 'properties' ? Object.fromEntries(Object.entries(v).map(([p, s]) => [p, bare(s)])) : bare(v)]));
}

const day = (v) => (v === undefined || v === null ? null : new Date(v));
const passed = (sunset, today) => sunset !== null && !Number.isNaN(sunset.getTime()) && sunset <= today;

function operations(spec) {
  const out = new Map();
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const m of METHODS) if (item[m]) out.set(`${m.toUpperCase()} ${path}`, { ...item[m], parameters: [...(item.parameters ?? []), ...(item[m].parameters ?? [])] });
  }
  return out;
}

/** response properties present in the old schema and gone from the new one (recursively), with their old schema */
function removedProperties(oldS, newS, path) {
  const out = [];
  if (!oldS || !newS || typeof oldS !== 'object' || typeof newS !== 'object') return out;
  for (const [name, o] of Object.entries(oldS.properties ?? {})) {
    const n = newS.properties?.[name];
    if (!n) out.push({ path: `${path}.${name}`, schema: o });
    else out.push(...removedProperties(o, n, `${path}.${name}`));
  }
  if (oldS.items && newS.items) out.push(...removedProperties(oldS.items, newS.items, `${path}[]`));
  return out;
}

const jsonOf = (r) => r?.content?.['application/json']?.schema ?? r?.content?.['application/problem+json']?.schema;

/**
 * @returns {{ breaking: string[], dangerous: string[], additive: string[], retired: string[], wordingOnly: boolean }}
 */
export function diffSpecs(oldRaw, newRaw, { today = new Date() } = {}) {
  const oldSpec = deref(oldRaw);
  const newSpec = deref(newRaw);
  const r = { breaking: [], dangerous: [], additive: [], retired: [] };
  const oldOps = operations(oldSpec);
  const newOps = operations(newSpec);

  for (const [id, oldOp] of oldOps) {
    const newOp = newOps.get(id);
    if (!newOp) {
      if (oldOp.deprecated && passed(day(oldOp['x-sunset']), today)) r.retired.push(`${id}: removed after its sunset ${oldOp['x-sunset']}`);
      else r.breaking.push(`${id}: operation removed${oldOp.deprecated ? ' before its sunset' : ''}`);
      continue;
    }
    const opBreaking = [];
    // deprecations of a request shape whose sunset has passed may now become the rule
    const expired = (oldOp['x-shopflow-deprecations'] ?? []).filter((d) => passed(day(d.sunset), today));
    const allow = (reason) => expired.find((d) => (d.allowsAfterSunset ?? []).some((s) => reason.includes(s)));

    // ── request: parameters
    const key = (p) => `${p.in}:${p.name.toLowerCase()}`;
    const oldParams = new Map(oldOp.parameters.map((p) => [key(p), p]));
    const newParams = new Map(newOp.parameters.map((p) => [key(p), p]));
    for (const [k, np] of newParams) {
      const op = oldParams.get(k);
      if (!op) { (np.required ? opBreaking : r.additive).push(`${id}: ${np.required ? 'new REQUIRED' : 'new optional'} parameter ${k}`); continue; }
      if (np.required && !op.required) opBreaking.push(`${id}: parameter ${k} became required`);
      for (const why of accepts(bare(np.schema), bare(op.schema), k)) opBreaking.push(`${id}: parameter ${why}`);
    }
    for (const [k] of oldParams) if (!newParams.has(k)) r.dangerous.push(`${id}: parameter ${k} removed — clients that send it are now ignored`);

    // ── request: body
    const oldBody = oldOp.requestBody?.content?.['application/json']?.schema;
    const newBody = newOp.requestBody?.content?.['application/json']?.schema;
    if (newOp.requestBody?.required && !oldOp.requestBody?.required) opBreaking.push(`${id}: request body became required`);
    if (oldBody && newBody) for (const why of accepts(bare(newBody), bare(oldBody), 'body')) opBreaking.push(`${id}: request ${why}`);
    if (oldBody && !newBody && newOp.requestBody === undefined) r.dangerous.push(`${id}: request body no longer read`);

    // ── responses
    for (const [status, oldRes] of Object.entries(oldOp.responses ?? {})) {
      const newRes = newOp.responses?.[status];
      if (!newRes) { (status.startsWith('2') ? opBreaking : r.dangerous).push(`${id}: response ${status} removed`); continue; }
      const oS = jsonOf(oldRes);
      const nS = jsonOf(newRes);
      if (oS && !nS) opBreaking.push(`${id} ${status}: JSON body removed`);
      if (oS && nS) {
        for (const why of accepts(bare(oS), bare(nS), 'body')) opBreaking.push(`${id} ${status}: response ${why}`);
        for (const gone of removedProperties(oS, nS, 'body')) {
          if (gone.schema.deprecated && passed(day(gone.schema['x-sunset']), today)) r.retired.push(`${id} ${status}: ${gone.path} removed after its sunset`);
          else opBreaking.push(`${id} ${status}: response field ${gone.path} removed${gone.schema.deprecated ? ` (deprecated, but ${gone.schema['x-removed-in'] ? `removed-in ${gone.schema['x-removed-in']}` : 'its sunset has not come'})` : ''}`);
        }
      }
      for (const [h, oh] of Object.entries(oldRes.headers ?? {})) {
        if (newRes.headers?.[h]) continue;
        if (oh.deprecated && passed(day(oh['x-sunset']), today)) r.retired.push(`${id} ${status}: header ${h} removed after its sunset`);
        else opBreaking.push(`${id} ${status}: response header ${h} removed`);
      }
      for (const h of Object.keys(newRes.headers ?? {})) if (!oldRes.headers?.[h]) r.additive.push(`${id} ${status}: new response header ${h}`);
      if (oS && nS) for (const p of newAdditions(oS, nS, 'body')) r.additive.push(`${id} ${status}: new response field ${p}`);
    }
    for (const status of Object.keys(newOp.responses ?? {})) {
      if (oldOp.responses?.[status]) continue;
      (status.startsWith('2') ? r.dangerous : r.additive).push(`${id}: new response ${status}${status.startsWith('2') ? ' — a client may not expect another success status' : ''}`);
    }
    if (oldBody && newBody) for (const p of newAdditions(oldBody, newBody, 'body')) r.additive.push(`${id}: new request field ${p}`);

    for (const b of opBreaking) {
      const d = allow(b);
      if (d) r.retired.push(`${b} — allowed: deprecation "${d.feature}" ended ${d.sunset}`);
      else r.breaking.push(b);
    }
  }
  for (const id of newOps.keys()) if (!oldOps.has(id)) r.additive.push(`${id}: new operation`);

  const strip = (s) => JSON.stringify(bare(s));
  r.wordingOnly = r.additive.length === 0 && r.breaking.length === 0 && r.retired.length === 0
    && strip(oldSpec.paths) === strip(newSpec.paths) && JSON.stringify(oldRaw) !== JSON.stringify(newRaw);
  return r;
}

function newAdditions(oldS, newS, path) {
  const out = [];
  if (!oldS || !newS || typeof oldS !== 'object' || typeof newS !== 'object') return out;
  for (const [name, n] of Object.entries(newS.properties ?? {})) {
    const o = oldS.properties?.[name];
    if (!o) out.push(`${path}.${name}`);
    else out.push(...newAdditions(o, n, `${path}.${name}`));
  }
  if (oldS.items && newS.items) out.push(...newAdditions(oldS.items, newS.items, `${path}[]`));
  return out;
}

const semver = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? ''); return m ? m.slice(1).map(Number) : null; };

/** info.version must say what the diff says */
export function checkVersion(oldVersion, newVersion, result) {
  const o = semver(oldVersion);
  const n = semver(newVersion);
  if (!o || !n) return [`info.version must be MAJOR.MINOR.PATCH (old ${oldVersion}, new ${newVersion})`];
  if (n[0] !== o[0]) return [`info.version major changed (${oldVersion} → ${newVersion}): a new major is a NEW document (/api/v${n[0]}), next to this one`];
  const raised = n[1] > o[1] || (n[1] === o[1] && n[2] > o[2]);
  if ((result.additive.length || result.retired.length) && n[1] <= o[1]) return [`additive changes need a minor bump: ${oldVersion} → ${o[0]}.${o[1] + 1}.0 (now ${newVersion})`];
  if (!raised && (n[1] < o[1] || (n[1] === o[1] && n[2] < o[2]))) return [`info.version went down (${oldVersion} → ${newVersion})`];
  return [];
}

/** deprecation hygiene: every deprecated thing says when it goes; nothing outlives its sunset */
export function lintSpec(raw, { today = new Date(), file = 'spec' } = {}) {
  const errors = [];
  const warnings = [];
  const soon = new Date(today.getTime() + 30 * 86_400_000);
  const visit = (node, path) => {
    if (Array.isArray(node)) { node.forEach((n, i) => visit(n, `${path}[${i}]`)); return; }
    if (!node || typeof node !== 'object') return;
    if (node.deprecated === true) {
      const sunset = day(node['x-sunset']);
      if (!sunset && !node['x-removed-in']) errors.push(`${file} ${path}: deprecated without x-sunset or x-removed-in`);
      else if (passed(sunset, today)) errors.push(`${file} ${path}: sunset ${node['x-sunset']} has passed — remove it now (the contract step)`);
      else if (sunset && sunset <= soon) warnings.push(`${file} ${path}: sunset ${node['x-sunset']} is within 30 days`);
    }
    for (const [i, d] of (node['x-shopflow-deprecations'] ?? []).entries()) {
      const at = `${path}.x-shopflow-deprecations[${i}] (${d.feature})`;
      const since = day(d.since);
      const sunset = day(d.sunset);
      if (!d.feature || !since || !sunset || !d.doc) errors.push(`${file} ${at}: needs feature, since, sunset and doc`);
      else if (sunset - since < 90 * 86_400_000) errors.push(`${file} ${at}: less than 90 days between since and sunset (ADR-033)`);
      else if (passed(sunset, today)) errors.push(`${file} ${at}: sunset ${d.sunset} has passed — make the rule unconditional and remove the entry`);
      else if (sunset <= soon) warnings.push(`${file} ${at}: sunset ${d.sunset} is within 30 days — check gateway_deprecated_responses_total`);
    }
    for (const [k, v] of Object.entries(node)) if (k !== 'x-shopflow-deprecations') visit(v, `${path}.${k}`);
  };
  visit(raw, '$');
  if (!semver(raw.info?.version)) errors.push(`${file}: info.version must be MAJOR.MINOR.PATCH`);
  return { errors, warnings };
}

// ── CLI ───────────────────────────────────────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const todayArg = opt('--today');
  const today = todayArg ? new Date(`${todayArg}T00:00:00Z`) : new Date();
  const base = opt('--base');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const read = (f) => YAML.parse(readFileSync(f, 'utf8'));
  let failed = false;
  const print = (file, r, versionErrors, lint) => {
    console.log(`${file}`);
    for (const [label, list] of [['✗ breaking', r?.breaking], ['⚠ dangerous', r?.dangerous], ['✓ retired', r?.retired], ['+ additive', r?.additive],
      ['✗ version', versionErrors], ['✗ lint', lint.errors], ['⚠ lint', lint.warnings]]) {
      // the same change in many responses (e.g. one more Problem field) is one line, with a count
      const groups = new Map();
      for (const line of list ?? []) {
        const i = line.indexOf(': ');
        const what = label.includes('additive') && i > 0 ? line.slice(i + 2) : line;
        groups.set(what, [...(groups.get(what) ?? []), line.slice(0, i)]);
      }
      for (const [what, where] of groups) console.log(`  ${label}: ${where.length > 1 ? `${what}  (×${where.length})` : (label.includes('additive') ? `${where[0]}: ${what}` : what)}`);
    }
    if (r?.wordingOnly) console.log('  = wording only');
    if (r && !r.breaking.length && !r.additive.length && !r.retired.length && !r.dangerous.length && !r.wordingOnly) console.log('  = no contract change');
    if (r?.breaking.length || versionErrors?.length || lint.errors.length) failed = true;
  };

  if (args[0] === 'diff') {
    const [, a, b] = args;
    const oldSpec = read(a);
    const newSpec = read(b);
    const r = diffSpecs(oldSpec, newSpec, { today });
    print(b, r, checkVersion(oldSpec.info?.version, newSpec.info?.version, r), lintSpec(newSpec, { today, file: b }));
  } else if (args[0] === 'lint') {
    for (const f of args.slice(1)) print(f, null, [], lintSpec(read(f), { today, file: f }));
  } else if (base) {
    const dir = join(root, 'docs/api');
    const files = readdirSync(dir).filter((f) => f.endsWith('.openapi.yaml'));
    const baseFiles = execFileSync('git', ['ls-tree', '--name-only', `${base}:docs/api`], { cwd: root, encoding: 'utf8' }).split('\n').filter((f) => f.endsWith('.openapi.yaml'));
    for (const f of baseFiles) if (!files.includes(f)) { console.log(`docs/api/${f}\n  ✗ breaking: the whole document was removed`); failed = true; }
    for (const f of files) {
      const newSpec = read(join(dir, f));
      const lint = lintSpec(newSpec, { today, file: `docs/api/${f}` });
      if (!baseFiles.includes(f)) { print(`docs/api/${f} (new document)`, null, [], lint); continue; }
      const oldSpec = YAML.parse(execFileSync('git', ['show', `${base}:docs/api/${f}`], { cwd: root, encoding: 'utf8' }));
      const r = diffSpecs(oldSpec, newSpec, { today });
      print(`docs/api/${f} (against ${base})`, r, checkVersion(oldSpec.info?.version, newSpec.info?.version, r), lint);
    }
  } else {
    console.error('usage: api-diff.js diff <old> <new> | --base <git-ref> | lint <file…>   [--today YYYY-MM-DD]');
    process.exit(64);
  }
  if (!existsSync(root)) process.exit(2);
  process.exit(failed ? 1 : 0);
}
