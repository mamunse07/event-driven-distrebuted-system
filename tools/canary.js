#!/usr/bin/env node
/**
 * Part 35.5 — Part 32.8's manual canary, as a tool the deploy pipeline runs.
 *
 *   node tools/canary.js candidates --manifests rendered.yaml --live live-deployments.json
 *       → the API Deployments whose image this release CHANGES (one per line). Workers are not canaried:
 *         they serve no HTTP traffic for the analysis to compare; they roll out normally.
 *   node tools/canary.js render --manifests rendered.yaml --deployment order-service-api > canary.yaml
 *       → `<name>-canary`: 1 replica, pod label track=canary, the NEW image; everything else (probes,
 *         resources, security context, ServiceAccount, volumes) exactly as the release's stable Deployment.
 *         Same Service labels, so it gets ~1/(N+1) of the traffic. The stable pods carry track=stable.
 *
 * rendered.yaml = `kustomize build overlays/production` after tools/promote.js pinned the release.
 * live-deployments.json = `kubectl get deploy -n shopflow -o json` (what runs now).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const isApi = (d) => d.spec?.template?.metadata?.labels?.['app.kubernetes.io/component'] === 'api';
const imagesOf = (d) => d.spec.template.spec.containers.map((c) => c.image);

/** Pure: which API Deployments get a NEW image from this release? (Not yet running = new = no canary.) */
export function candidates(rendered, live) {
  const running = new Map(live.map((d) => [d.metadata.name, imagesOf(d)]));
  return rendered.filter((d) => d.kind === 'Deployment' && isApi(d) && running.has(d.metadata.name)
    && JSON.stringify(imagesOf(d)) !== JSON.stringify(running.get(d.metadata.name)))
    .map((d) => d.metadata.name);
}

/** Pure: the canary Deployment for one stable Deployment of the rendered release. */
export function canaryOf(rendered, name, replicas = 1) {
  const stable = rendered.find((d) => d.kind === 'Deployment' && d.metadata.name === name);
  if (!stable) throw new Error(`no Deployment ${name} in the rendered manifests`);
  if (!isApi(stable)) throw new Error(`${name} is not an API Deployment: workers are not canaried`);
  const c = structuredClone(stable);
  c.metadata = { name: `${name}-canary`, namespace: stable.metadata.namespace, labels: { ...stable.metadata.labels, track: 'canary' } };
  c.spec.replicas = replicas;
  c.spec.selector = { matchLabels: { ...stable.spec.selector.matchLabels, track: 'canary' } };
  c.spec.template.metadata.labels = { ...stable.spec.template.metadata.labels, track: 'canary' };
  delete c.status;
  return c;
}

const loadAll = (file) => YAML.parseAllDocuments(readFileSync(file, 'utf8')).map((d) => d.toJS()).filter(Boolean);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  try {
    const rendered = loadAll(opt('--manifests'));
    if (cmd === 'candidates') {
      const live = JSON.parse(readFileSync(opt('--live'), 'utf8')).items;
      for (const n of candidates(rendered, live)) console.log(n);
    } else if (cmd === 'render') {
      process.stdout.write(YAML.stringify(canaryOf(rendered, opt('--deployment'), Number(opt('--replicas') ?? 1))));
    } else {
      throw new Error('usage: canary.js candidates|render …');
    }
  } catch (err) {
    console.error(`canary: ${err.message}`);
    process.exit(1);
  }
}
