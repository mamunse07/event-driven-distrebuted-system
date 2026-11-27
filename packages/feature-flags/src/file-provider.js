import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  OpenFeatureEventEmitter, ProviderEvents, FlagNotFoundError, TypeMismatchError, TargetingKeyMissingError,
  StandardResolutionReasons as R,
} from '@openfeature/server-sdk';

/**
 * Part 35.6 — an OpenFeature provider that reads flags from a JSON file (in Kubernetes: a ConfigMap mounted
 * as a volume) and re-reads it when it changes, without a restart.
 *
 *   {
 *     "flags": {
 *       "checkout.require-expected-total": {
 *         "description": "…", "owner": "checkout", "type": "release", "expires": "2027-02-28",
 *         "state": "ENABLED",                         // DISABLED = always the default variant (kill switch)
 *         "variants": { "on": true, "off": false },
 *         "defaultVariant": "off",
 *         "allow": { "on": ["cus_internal_1"] },      // explicit targeting (staff, test accounts)
 *         "rollout": { "variant": "on", "percentage": 10 }   // then a stable share of everyone else
 *       }
 *     }
 *   }
 *
 * Rollout buckets are STABLE: sha256(flagKey ":" targetingKey) → 0.00–99.99. The same customer gets the same
 * answer on every pod and every request, and raising 10 % → 25 % keeps the first 10 % in.
 * A broken file never replaces a good one: the last valid configuration stays in force.
 */
export function bucketOf(flagKey, targetingKey) {
  const h = createHash('sha256').update(`${flagKey}:${targetingKey}`).digest();
  return (h.readUInt32BE(0) % 10_000) / 100;
}

export function validateFlags(config) {
  const problems = [];
  if (!config || typeof config.flags !== 'object') return ['top level must be { "flags": { … } }'];
  for (const [key, f] of Object.entries(config.flags)) {
    const at = (m) => problems.push(`${key}: ${m}`);
    if (!f.variants || typeof f.variants !== 'object' || Object.keys(f.variants).length === 0) at('variants missing');
    else {
      const types = new Set(Object.values(f.variants).map((v) => typeof v));
      if (types.size !== 1) at('all variants must have the same type');
      if (!(f.defaultVariant in f.variants)) at(`defaultVariant "${f.defaultVariant}" is not a variant`);
      if (f.rollout && !(f.rollout.variant in f.variants)) at(`rollout variant "${f.rollout.variant}" is not a variant`);
      if (f.rollout && !(f.rollout.percentage >= 0 && f.rollout.percentage <= 100)) at('rollout.percentage must be 0–100');
      for (const v of Object.keys(f.allow ?? {})) if (!(v in f.variants)) at(`allow names unknown variant "${v}"`);
    }
    if (!['ENABLED', 'DISABLED'].includes(f.state)) at('state must be ENABLED or DISABLED');
  }
  return problems;
}

export class FileFlagProvider {
  metadata = { name: 'shopflow-file' };
  runsOn = 'server';
  events = new OpenFeatureEventEmitter();

  constructor({ file, reloadMs = 10_000, logger = console, onReload = () => {} }) {
    this.file = file;
    this.reloadMs = reloadMs;
    this.logger = logger;
    this.onReload = onReload;
    this.flags = {};
    this.hash = null;
  }

  async initialize() {
    await this.#load();                          // a missing/broken file at start: no flags → code defaults
    if (this.reloadMs > 0) {
      // poll, not fs.watch: a ConfigMap update is an atomic symlink swap that watchers often miss
      this.timer = setInterval(() => this.#load().catch(() => {}), this.reloadMs);
      this.timer.unref();
    }
  }

  async onClose() { clearInterval(this.timer); }

  async #load() {
    let text;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if (this.hash === null) this.logger.warn({ file: this.file, err: err.message }, 'feature flags: no file — code defaults apply');
      this.hash ??= 'missing';
      return;
    }
    const hash = createHash('sha256').update(text).digest('hex');
    if (hash === this.hash) return;
    let config;
    try { config = JSON.parse(text); } catch (err) { return this.#reject([`not JSON: ${err.message}`], hash); }
    const problems = validateFlags(config);
    if (problems.length) return this.#reject(problems, hash);
    const before = this.flags;
    this.flags = config.flags;
    this.hash = hash;
    const changed = [...new Set([...Object.keys(before), ...Object.keys(this.flags)])]
      .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(this.flags[k]));
    if (changed.length) {
      this.logger.info({ flagsChanged: changed }, 'feature flags reloaded');
      this.events.emit(ProviderEvents.ConfigurationChanged, { flagsChanged: changed });
      this.onReload({ ok: true, changed });
    }
  }

  #reject(problems, hash) {
    this.hash = hash;                             // do not log the same broken file every 10 s
    this.logger.error({ file: this.file, problems }, 'feature flags: invalid file IGNORED — keeping the last valid flags');
    this.onReload({ ok: false, problems });
  }

  #resolve(flagKey, defaultValue, context, type) {
    const f = this.flags[flagKey];
    if (!f) throw new FlagNotFoundError(`flag ${flagKey} is not defined`);
    const pick = (variant, reason) => {
      const value = f.variants[variant];
      if (typeof value !== type) throw new TypeMismatchError(`flag ${flagKey} is ${typeof value}, asked for ${type}`);
      return { value, variant, reason, flagMetadata: { owner: f.owner ?? '', type: f.type ?? '' } };
    };
    if (f.state === 'DISABLED') return pick(f.defaultVariant, R.DISABLED);
    const key = context?.targetingKey;
    for (const [variant, keys] of Object.entries(f.allow ?? {})) {
      if (key && keys.includes(key)) return pick(variant, R.TARGETING_MATCH);
    }
    if (f.rollout) {
      if (!key) throw new TargetingKeyMissingError(`flag ${flagKey} rolls out by percentage: targetingKey required`);
      if (bucketOf(flagKey, key) < f.rollout.percentage) return pick(f.rollout.variant, R.SPLIT);
    }
    return pick(f.defaultVariant, R.DEFAULT);
  }

  async resolveBooleanEvaluation(k, d, c) { return this.#resolve(k, d, c, 'boolean'); }
  async resolveStringEvaluation(k, d, c) { return this.#resolve(k, d, c, 'string'); }
  async resolveNumberEvaluation(k, d, c) { return this.#resolve(k, d, c, 'number'); }
  async resolveObjectEvaluation(k, d, c) { return this.#resolve(k, d, c, 'object'); }
}
