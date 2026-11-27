#!/usr/bin/env node
/**
 * Part 35.4 — promote a release into an environment's overlay: pin every image to the release's DIGEST.
 *
 *   node tools/promote.js --release release.json --overlay infrastructure/k8s/overlays/staging
 *   node tools/promote.js --release release.json --overlay … --check        # is the overlay pinned to it?
 *   node tools/promote.js --same infrastructure/k8s/overlays/staging infrastructure/k8s/overlays/production
 *
 * Edits the overlay's kustomization.yaml `images:` entries in place (comments kept): for an entry whose name
 * ends in shopflow/<service>, newName = the release's repository, digest = the release's digest, no newTag.
 * The pipeline runs it in its checkout and applies the result (Part 35.4); `--same` is the promotion gate
 * "production gets exactly what staging tested".
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const serviceOf = (imageName) => /(?:^|\/)shopflow\/([a-z0-9-]+)$/.exec(imageName)?.[1];

function images(doc) {
  const seq = doc.get('images', true);
  if (!seq) throw new Error('the overlay has no images: block');
  return seq.items;
}

/** Pure on a YAML document: pin its images to the release. Returns what changed. */
export function pin(doc, release) {
  const changes = [];
  for (const item of images(doc)) {
    const name = item.get('name');
    const svc = serviceOf(name);
    const r = svc && release.services[svc];
    if (!r) throw new Error(`overlay image ${name}: not in the release (release has ${Object.keys(release.services).join(', ')})`);
    const before = item.get('digest') ?? item.get('newTag');
    item.set('newName', `${release.registry}/shopflow/${svc}`);
    item.set('digest', r.digest);
    item.delete('newTag');
    if (before !== r.digest) changes.push({ service: svc, from: before ?? null, to: r.digest, version: r.version });
  }
  return changes;
}

/** Pure: does the document pin exactly the release's digests? Returns the problems (empty = yes). */
export function check(doc, release) {
  return images(doc).flatMap((item) => {
    const svc = serviceOf(item.get('name'));
    const want = release.services[svc]?.digest;
    if (item.get('newTag')) return [`${svc}: pinned to a TAG (${item.get('newTag')}), not a digest`];
    if (item.get('digest') !== want) return [`${svc}: ${item.get('digest')} ≠ release ${want}`];
    return [];
  });
}

/** Pure: the {service → digest} an overlay pins. */
export function pinned(doc) {
  return Object.fromEntries(images(doc).map((i) => [serviceOf(i.get('name')), i.get('digest') ?? `tag:${i.get('newTag')}`]));
}

const load = (overlay) => YAML.parseDocument(readFileSync(join(overlay, 'kustomization.yaml'), 'utf8'));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  try {
    if (args[0] === '--same') {
      const [a, b] = [pinned(load(args[1])), pinned(load(args[2]))];
      const diff = Object.keys(b).filter((s) => a[s] !== b[s] || !String(b[s]).startsWith('sha256:'));
      if (diff.length) {
        for (const s of diff) console.error(`  ${s}: ${args[1]} ${a[s]}  ≠  ${args[2]} ${b[s]}`);
        throw new Error('the overlays do not pin the same digests');
      }
      console.log(`same digests in both overlays: ${Object.keys(b).join(', ')}`);
    } else {
      const release = JSON.parse(readFileSync(opt('--release'), 'utf8'));
      const overlay = opt('--overlay');
      const doc = load(overlay);
      if (args.includes('--check')) {
        const problems = check(doc, release);
        if (problems.length) { problems.forEach((p) => console.error(`  ${p}`)); throw new Error(`${overlay} is not pinned to release ${release.gitSha}`); }
        console.log(`${overlay} is pinned to release ${release.gitSha}`);
      } else {
        const changes = pin(doc, release);
        writeFileSync(join(overlay, 'kustomization.yaml'), doc.toString({ lineWidth: 0 }));
        console.log(JSON.stringify({ overlay, release: release.gitSha, changes }, null, 2));
      }
    }
  } catch (err) {
    console.error(`promote: ${err.message}`);
    process.exit(1);
  }
}
