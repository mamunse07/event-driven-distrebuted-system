// @shopflow/feature-flags — Part 35.6. The OpenFeature API (vendor-neutral: the code asks a client, the
// provider decides where flags come from) + ShopFlow's file provider + a metric per evaluation.
import { OpenFeature } from '@openfeature/server-sdk';
import { counter } from '@shopflow/observability';
import { FileFlagProvider } from './file-provider.js';

export { FileFlagProvider, bucketOf, validateFlags } from './file-provider.js';

/** feature_flag_evaluations_total{flag, variant, reason} — bounded: the flag set is small and reviewed. */
const evaluations = () => counter({
  name: 'feature_flag_evaluations_total',
  help: 'Feature flag evaluations by flag, variant and reason (Part 35.6)',
  labelNames: ['flag', 'variant', 'reason'],
});

const metricsHook = {
  after(hookContext, details) {
    evaluations().inc({ flag: hookContext.flagKey, variant: details.variant ?? String(details.value), reason: details.reason ?? 'UNKNOWN' });
  },
  error(hookContext, err) {
    evaluations().inc({ flag: hookContext.flagKey, variant: 'default', reason: `ERROR:${err.code ?? 'GENERAL'}` });
  },
};

/**
 * Set up flags for this process and return an OpenFeature client.
 *   const flags = await createFeatureFlags({ file: config.FEATURE_FLAGS_FILE, logger });
 *   if (await flags.getBooleanValue('checkout.require-expected-total', false, { targetingKey: customerId })) …
 * The default passed in CODE is the answer when the flag, the file or the provider is missing: choose the
 * safe/old behaviour as default.
 */
export async function createFeatureFlags({ file, reloadMs = 10_000, logger, domain = 'shopflow' }) {
  const provider = new FileFlagProvider({ file, reloadMs, logger });
  await OpenFeature.setProviderAndWait(domain, provider);
  const client = OpenFeature.getClient(domain);
  client.addHooks(metricsHook);
  return client;
}

/**
 * The same, without waiting: for a synchronous composition root. Until the file is read (milliseconds),
 * evaluations answer the code default with reason ERROR / PROVIDER_NOT_READY — the safe behaviour.
 */
export function openFeatureFlags({ file, reloadMs = 10_000, logger, domain = 'shopflow' }) {
  OpenFeature.setProvider(domain, new FileFlagProvider({ file, reloadMs, logger }));
  const client = OpenFeature.getClient(domain);
  client.addHooks(metricsHook);
  return client;
}

/** For tests and for services that start without a flags file: every flag answers its code default. */
export function noFlags() {
  return { getBooleanValue: async (_k, d) => d, getStringValue: async (_k, d) => d, getNumberValue: async (_k, d) => d, getObjectValue: async (_k, d) => d };
}

export const closeFeatureFlags = () => OpenFeature.close();
