// Part 35.6 — @shopflow/feature-flags through the real OpenFeature server SDK.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFeatureFlags, closeFeatureFlags, bucketOf, validateFlags, noFlags } from '../src/index.js';
import { registry } from '@shopflow/observability';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const flag = (over = {}) => ({
  description: 'test', owner: 'checkout', type: 'release', expires: '2099-01-01', state: 'ENABLED',
  variants: { on: true, off: false }, defaultVariant: 'off', ...over,
});

let dir; let file;
const write = (flags) => writeFileSync(file, JSON.stringify({ flags }));
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'flags-')); file = join(dir, 'feature-flags.json'); });
afterEach(async () => { await closeFeatureFlags(); rmSync(dir, { recursive: true, force: true }); });

describe('evaluation', () => {
  it('default variant, explicit targeting, disabled = kill switch', async () => {
    write({ f: flag({ allow: { on: ['cus_staff'] } }) });
    const flags = await createFeatureFlags({ file, logger: silent, reloadMs: 0 });
    expect(await flags.getBooleanValue('f', true, { targetingKey: 'cus_1' })).toBe(false);
    expect(await flags.getBooleanValue('f', false, { targetingKey: 'cus_staff' })).toBe(true);
    const d = await flags.getBooleanDetails('f', false, { targetingKey: 'cus_staff' });
    expect(d.reason).toBe('TARGETING_MATCH');
  });

  it('a percentage rollout is stable per customer and close to the percentage', async () => {
    write({ f: flag({ rollout: { variant: 'on', percentage: 10 } }) });
    const flags = await createFeatureFlags({ file, logger: silent, reloadMs: 0 });
    const ids = Array.from({ length: 5000 }, (_, i) => `cus_${i}`);
    const first = await Promise.all(ids.map((id) => flags.getBooleanValue('f', false, { targetingKey: id })));
    const again = await Promise.all(ids.map((id) => flags.getBooleanValue('f', false, { targetingKey: id })));
    expect(again).toEqual(first);                                   // stable
    const share = first.filter(Boolean).length / ids.length;
    expect(share).toBeGreaterThan(0.08); expect(share).toBeLessThan(0.12);
  });

  it('raising the percentage keeps everyone who already had the feature', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `cus_${i}`);
    const at = (p) => new Set(ids.filter((id) => bucketOf('f', id) < p));
    for (const id of at(10)) expect(at(25).has(id)).toBe(true);
  });

  it('errors fall back to the CODE default: unknown flag, wrong type, rollout without a customer', async () => {
    write({ f: flag({ rollout: { variant: 'on', percentage: 50 } }) });
    const flags = await createFeatureFlags({ file, logger: silent, reloadMs: 0 });
    expect((await flags.getBooleanDetails('nope', true)).errorCode).toBe('FLAG_NOT_FOUND');
    expect(await flags.getBooleanValue('nope', true)).toBe(true);
    expect((await flags.getStringDetails('f', 'x', { targetingKey: 'c' })).errorCode).toBe('TYPE_MISMATCH');
    expect((await flags.getBooleanDetails('f', false, {})).errorCode).toBe('TARGETING_KEY_MISSING');
  });

  it('no file at all: every flag answers its code default', async () => {
    const flags = await createFeatureFlags({ file: join(dir, 'missing.json'), logger: silent, reloadMs: 0 });
    expect(await flags.getBooleanValue('f', false, { targetingKey: 'c' })).toBe(false);
    expect(await noFlags().getBooleanValue('f', true)).toBe(true);
  });

  it('every evaluation is counted by flag, variant and reason', async () => {
    write({ g: flag({ state: 'DISABLED' }) });
    const flags = await createFeatureFlags({ file, logger: silent, reloadMs: 0 });
    await flags.getBooleanValue('g', true, { targetingKey: 'c' });
    const text = await registry.metrics();
    expect(text).toMatch(/feature_flag_evaluations_total\{[^}]*flag="g",variant="off",reason="DISABLED"[^}]*\} 1/);
  });
});

describe('reload', () => {
  it('picks up a changed file without a restart, and ignores a broken one', async () => {
    write({ f: flag() });
    const flags = await createFeatureFlags({ file, logger: silent, reloadMs: 50 });
    expect(await flags.getBooleanValue('f', false, { targetingKey: 'c' })).toBe(false);

    write({ f: flag({ defaultVariant: 'on' }) });
    await new Promise((r) => setTimeout(r, 200));
    expect(await flags.getBooleanValue('f', false, { targetingKey: 'c' })).toBe(true);

    writeFileSync(file, '{ "flags": { "f": { "state": "ENABLED", "variants": { "on": true }, "defaultVariant": "o');   // truncated
    await new Promise((r) => setTimeout(r, 200));
    expect(await flags.getBooleanValue('f', false, { targetingKey: 'c' })).toBe(true);   // last valid config kept
  });
});

describe('validateFlags', () => {
  it('rejects inconsistent definitions', () => {
    expect(validateFlags({ flags: { a: flag({ defaultVariant: 'maybe' }) } })[0]).toMatch(/defaultVariant "maybe"/);
    expect(validateFlags({ flags: { a: flag({ variants: { on: true, off: 'no' } }) } })[0]).toMatch(/same type/);
    expect(validateFlags({ flags: { a: flag({ rollout: { variant: 'on', percentage: 150 } }) } })[0]).toMatch(/0–100/);
    expect(validateFlags({ flags: { a: flag() } })).toEqual([]);
  });
});
