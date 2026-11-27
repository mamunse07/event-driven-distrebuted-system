#!/usr/bin/env node
/**
 * Part 35.2 — which parts of the monorepo does a change affect?
 *
 *   node tools/affected.js --base origin/main [--head HEAD] [--github-output]
 *   git diff --name-only … | node tools/affected.js --stdin
 *
 * Rules (the workspace graph comes from the package.json files, not from a hand-kept list):
 *   services/<svc>/**                     → that service
 *   packages/<pkg>/**                     → that package + every workspace that depends on it, transitively
 *   package-lock.json, package.json, Dockerfile, .dockerignore, .github/**  → EVERYTHING (a global input)
 *   infrastructure/terraform/**           → terraform
 *   infrastructure/k8s/**                 → manifests
 *   infrastructure/observability/**, slos.yaml → slo checks
 *   docs/**, labs/**, load/**, *.md       → nothing to build or deploy
 *   anything else (tools/**, …)           → the checks run, nothing is rebuilt
 *
 * Output (JSON, and with --github-output also as step outputs for a job matrix):
 *   { services, packages, workspaces, all, terraform, manifests, slo, buildNothing }
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The workspace graph: name → { dir, kind, deps (internal only) }. */
export function loadWorkspaces(root = ROOT) {
  const out = new Map();
  for (const kind of ['packages', 'services']) {
    for (const entry of readdirSync(join(root, kind), { withFileTypes: true })) {
      const file = join(root, kind, entry.name, 'package.json');
      if (!entry.isDirectory() || !existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, 'utf8'));
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })
        .filter((d) => d.startsWith('@shopflow/'));
      out.set(pkg.name, { dir: `${kind}/${entry.name}`, kind, short: entry.name, deps, version: pkg.version });
    }
  }
  return out;
}

const GLOBAL = [/^package(-lock)?\.json$/, /^Dockerfile$/, /^\.dockerignore$/, /^\.github\//];
const NOTHING = [/^docs\//, /^labs\//, /^load\//, /\.md$/];

/** Pure: changed files + workspace graph → what is affected. */
export function affected(changedFiles, workspaces) {
  const byDir = new Map([...workspaces].map(([name, w]) => [w.dir, name]));
  const dependents = new Map([...workspaces.keys()].map((n) => [n, new Set()]));
  for (const [name, w] of workspaces) for (const d of w.deps) dependents.get(d)?.add(name);

  const touched = new Set();
  const result = { all: false, terraform: false, manifests: false, slo: false };
  for (const raw of changedFiles) {
    const file = raw.trim();
    if (!file) continue;
    if (GLOBAL.some((re) => re.test(file))) { result.all = true; continue; }
    if (file.startsWith('infrastructure/terraform/')) { result.terraform = true; continue; }
    if (file.startsWith('infrastructure/k8s/')) { result.manifests = true; continue; }
    if (file.startsWith('infrastructure/observability/') || file === 'slos.yaml') { result.slo = true; continue; }
    const m = /^(packages|services)\/([^/]+)\//.exec(file);
    if (m && !NOTHING.some((re) => re.test(file))) {
      const name = byDir.get(`${m[1]}/${m[2]}`);
      if (name) touched.add(name);
    }
  }

  // close over the reverse dependency edges: a package change reaches everything that imports it
  const reached = new Set();
  const queue = result.all ? [...workspaces.keys()] : [...touched];
  while (queue.length) {
    const n = queue.pop();
    if (reached.has(n)) continue;
    reached.add(n);
    for (const d of dependents.get(n) ?? []) queue.push(d);
  }

  const sorted = (kind) => [...reached].filter((n) => workspaces.get(n).kind === kind).map((n) => workspaces.get(n).short).sort();
  const services = sorted('services');
  return {
    services,
    packages: sorted('packages'),
    workspaces: [...reached].map((n) => workspaces.get(n).dir).sort(),
    ...result,
    buildNothing: services.length === 0,
  };
}

function changedFromGit(base, head) {
  const mergeBase = execFileSync('git', ['merge-base', base, head], { cwd: ROOT, encoding: 'utf8' }).trim();
  return execFileSync('git', ['diff', '--name-only', mergeBase, head], { cwd: ROOT, encoding: 'utf8' }).split('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  let files;
  if (args.includes('--stdin')) files = readFileSync(0, 'utf8').split('\n');
  else if (args.includes('--all')) files = ['package.json'];
  else files = changedFromGit(opt('--base') ?? 'origin/main', opt('--head') ?? 'HEAD');

  const result = affected(files, loadWorkspaces());
  console.log(JSON.stringify(result, null, 2));
  if (args.includes('--github-output') && process.env.GITHUB_OUTPUT) {
    // one line per output; arrays as JSON so a matrix can use fromJSON(...)
    const lines = Object.entries(result).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  }
}
