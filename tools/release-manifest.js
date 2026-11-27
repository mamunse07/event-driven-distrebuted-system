#!/usr/bin/env node
/**
 * Part 35.3 — the release manifest: WHICH image (by digest) of every service makes up one release.
 *
 *   node tools/release-manifest.js --registry <host> --sha <git sha> --built <dir> [--previous release.json] > release.json
 *
 *   --built     one JSON file per image built by THIS pipeline run: { "service", "version", "tag", "digest" }
 *               (written by the image job from the registry's answer: the digest is what was pushed)
 *   --previous  the last release: services this run did not rebuild (tools/affected.js) keep their image
 *
 * A release is cumulative: { gitSha, services: { <svc>: { version, tag, digest, image, builtFrom } } }.
 * Deployments refer to `image` (repository@sha256:…), never to a tag: a tag can be moved, a digest cannot.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIGEST = /^sha256:[a-f0-9]{64}$/;
export const imageTag = (version, sha) => `${version}-${sha.slice(0, 7)}`;

/** Pure: previous release + this run's built images → the new release. Throws on anything inconsistent. */
export function buildRelease({ registry, gitSha, built, previous, now = new Date() }) {
  if (!/^[a-f0-9]{7,40}$/.test(gitSha)) throw new Error(`not a git sha: ${gitSha}`);
  if (previous && previous.registry !== registry) {
    throw new Error(`previous release is from ${previous.registry}, this one from ${registry}: promote, do not mix registries`);
  }
  const services = structuredClone(previous?.services ?? {});
  const seen = new Set();
  for (const b of built) {
    if (!b.service || !b.version || !b.digest) throw new Error(`incomplete build record: ${JSON.stringify(b)}`);
    if (!DIGEST.test(b.digest)) throw new Error(`${b.service}: "${b.digest}" is not a sha256 digest`);
    if (seen.has(b.service)) throw new Error(`${b.service} built twice in one run`);
    seen.add(b.service);
    const expectedTag = imageTag(b.version, gitSha);
    if (b.tag !== expectedTag) throw new Error(`${b.service}: tag ${b.tag}, expected ${expectedTag} (version-sha)`);
    services[b.service] = {
      version: b.version, tag: b.tag, digest: b.digest,
      image: `${registry}/shopflow/${b.service}@${b.digest}`, builtFrom: gitSha,
    };
  }
  return { schema: 1, gitSha, createdAt: now.toISOString(), registry, rebuilt: [...seen].sort(), services };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const dir = opt('--built');
  const built = dir ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))) : [];
  const previous = opt('--previous') ? JSON.parse(readFileSync(opt('--previous'), 'utf8')) : undefined;
  try {
    console.log(JSON.stringify(buildRelease({ registry: opt('--registry'), gitSha: opt('--sha'), built, previous }), null, 2));
  } catch (err) {
    console.error(`release-manifest: ${err.message}`);
    process.exit(1);
  }
}
