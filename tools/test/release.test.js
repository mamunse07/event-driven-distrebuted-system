// Part 35.3–35.4 — tests for tools/release-manifest.js and tools/promote.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { buildRelease, imageTag } from '../release-manifest.js';
import { pin, check, pinned } from '../promote.js';

const REG = '000000000000.dkr.ecr.eu-central-1.amazonaws.com';
const d = (c) => `sha256:${c.repeat(64)}`;
const SHA1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA2 = 'ffeeddccbbaa99887766554433221100ffeeddcc';
const rec = (service, version, sha, c) => ({ service, version, tag: imageTag(version, sha), digest: d(c) });

test('a release records every image by digest, and the commit that built it', () => {
  const r = buildRelease({ registry: REG, gitSha: SHA1, built: [rec('order-service', '0.34.0', SHA1, 'a')] });
  assert.equal(r.services['order-service'].image, `${REG}/shopflow/order-service@${d('a')}`);
  assert.equal(r.services['order-service'].tag, '0.34.0-a1b2c3d');
  assert.deepEqual(r.rebuilt, ['order-service']);
});

test('a release is cumulative: services not rebuilt keep the previous image', () => {
  const r1 = buildRelease({ registry: REG, gitSha: SHA1, built: [rec('order-service', '0.34.0', SHA1, 'a'), rec('payment-service', '0.34.0', SHA1, 'b')] });
  const r2 = buildRelease({ registry: REG, gitSha: SHA2, built: [rec('payment-service', '0.35.0', SHA2, 'c')], previous: r1 });
  assert.equal(r2.services['order-service'].digest, d('a'));
  assert.equal(r2.services['order-service'].builtFrom, SHA1);
  assert.equal(r2.services['payment-service'].digest, d('c'));
  assert.deepEqual(r2.rebuilt, ['payment-service']);
});

test('refuses what would make a release ambiguous', () => {
  assert.throws(() => buildRelease({ registry: REG, gitSha: SHA1, built: [{ ...rec('order-service', '0.34.0', SHA1, 'a'), digest: '0.34.0' }] }), /not a sha256 digest/);
  assert.throws(() => buildRelease({ registry: REG, gitSha: SHA1, built: [{ ...rec('order-service', '0.34.0', SHA1, 'a'), tag: 'latest' }] }), /expected 0.34.0-a1b2c3d/);
  assert.throws(() => buildRelease({ registry: REG, gitSha: SHA1, built: [rec('order-service', '0.34.0', SHA1, 'a'), rec('order-service', '0.34.0', SHA1, 'b')] }), /built twice/);
  const other = buildRelease({ registry: 'localhost:5000', gitSha: SHA1, built: [] });
  assert.throws(() => buildRelease({ registry: REG, gitSha: SHA2, built: [], previous: other }), /do not mix registries/);
});

const release = buildRelease({ registry: REG, gitSha: SHA1, built: ['api-gateway', 'order-service', 'inventory-service', 'payment-service'].map((s, i) => rec(s, '0.35.0', SHA1, 'abcd'[i])) });
const overlay = (env) => YAML.parseDocument(readFileSync(new URL(`../../infrastructure/k8s/overlays/${env}/kustomization.yaml`, import.meta.url), 'utf8'));

test('promote pins the real overlays to digests and drops the tags (comments survive)', () => {
  for (const env of ['staging', 'production']) {
    const doc = overlay(env);
    assert.ok(check(doc, release).length > 0, `${env} starts on tags`);
    const changes = pin(doc, release);
    assert.equal(changes.length, 4);
    assert.deepEqual(check(doc, release), []);
    const text = doc.toString({ lineWidth: 0 });
    assert.doesNotMatch(text, /newTag:/);
    assert.match(text, /Part 35/, 'the overlay header comment is kept');
  }
});

test('--same: production may only get what staging pins', () => {
  const stg = overlay('staging'); const prod = overlay('production');
  pin(stg, release); pin(prod, release);
  assert.deepEqual(pinned(stg), pinned(prod));
  const later = buildRelease({ registry: REG, gitSha: SHA2, built: [rec('order-service', '0.35.1', SHA2, 'e')], previous: release });
  pin(prod, later);
  assert.notDeepEqual(pinned(stg), pinned(prod));
});

test('an overlay image that the release does not know is an error, not a silent skip', () => {
  const small = buildRelease({ registry: REG, gitSha: SHA1, built: [rec('order-service', '0.35.0', SHA1, 'a')] });
  assert.throws(() => pin(overlay('production'), small), /api-gateway: not in the release/);
});

// Part 35.6 — tools/check-flags.js
import { checkFlags } from '../check-flags.js';
const flagDef = (over = {}) => ({ description: 'd', owner: 'o', type: 'release', expires: '2027-01-31', state: 'ENABLED', variants: { on: true, off: false }, defaultVariant: 'off', ...over });

test('check-flags: temporary flags expire, long-lived ones need no date, overlays cannot invent flags', () => {
  const today = new Date('2026-11-16');
  const files = (base, overlay) => [{ path: 'k8s/base/flags/feature-flags.json', config: { flags: base } }, { path: 'k8s/overlays/production/flags/feature-flags.json', config: { flags: overlay } }];
  assert.deepEqual(checkFlags(files({ a: flagDef() }, { a: flagDef() }), today), []);
  assert.match(checkFlags(files({ a: flagDef({ expires: '2026-10-01' }) }, {}), today)[0], /EXPIRED/);
  assert.match(checkFlags(files({ a: flagDef({ expires: '2027-12-31' }) }, {}), today)[0], /more than 120 days/);
  assert.deepEqual(checkFlags(files({ k: flagDef({ type: 'ops', expires: undefined }) }, {}), today), []);
  assert.match(checkFlags(files({ a: flagDef() }, { b: flagDef() }), today)[0], /not defined in the base/);
  assert.match(checkFlags(files({ a: flagDef({ owner: undefined }) }, {}), today)[0], /owner missing/);
});
