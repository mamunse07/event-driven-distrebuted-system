// Part 35.6 lab — the production flags file, 10 000 customers, a percentage change and a broken file,
// evaluated through the OpenFeature client that order-service uses. Run: node labs/part-35/flags-lab.js
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFeatureFlags, closeFeatureFlags } from '@shopflow/feature-flags';

const FLAG = 'checkout.require-expected-total';
const dir = mkdtempSync(join(tmpdir(), 'flags-'));
const file = join(dir, 'feature-flags.json');
copyFileSync('infrastructure/k8s/overlays/production/flags/feature-flags.json', file);
const quiet = { info() {}, warn: (o, m) => console.log(`  provider warns: ${m ?? o}`), error() {} };
const flags = await createFeatureFlags({ file, reloadMs: 200, logger: quiet });
const customers = Array.from({ length: 10_000 }, (_, i) => `cus_${String(i).padStart(5, '0')}`);
const on = async () => {
  const s = new Set();
  for (const c of customers) if (await flags.getBooleanValue(FLAG, false, { targetingKey: c })) s.add(c);
  return s;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const setPercentage = (p) => {
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  doc.flags[FLAG].rollout.percentage = p;
  writeFileSync(file, JSON.stringify(doc, null, 2));
};

const a = await on();
console.log(`1 production file (10 %):     ${a.size} of 10000 customers get the rule`);
const staff = await flags.getBooleanValue(FLAG, false, { targetingKey: 'usr_staff_checkout_1' });
const d = await flags.getBooleanDetails(FLAG, false, { targetingKey: 'usr_staff_checkout_1' });
console.log(`  staff account: ${staff} (reason ${d.reason}); no customer id: ${(await flags.getBooleanDetails(FLAG, false, {})).value} (${(await flags.getBooleanDetails(FLAG, false, {})).errorCode})`);
const again = await on();
console.log(`  asked again: identical answers for all 10000: ${[...a].every((c) => again.has(c)) && a.size === again.size}`);

setPercentage(20); await wait(700);
const b = await on();
console.log(`2 file changed to 20 %, no restart: ${b.size} customers; everyone from step 1 still in: ${[...a].every((c) => b.has(c))}`);

writeFileSync(file, '{"flags": {"checkout.require-expected-'); await wait(700);
const c = await on();
console.log(`3 file truncated: still ${c.size} customers (last valid configuration kept)`);

const doc = JSON.parse(JSON.stringify({ flags: { [FLAG]: { ...JSON.parse(readFileSync('infrastructure/k8s/overlays/production/flags/feature-flags.json', 'utf8')).flags[FLAG], state: 'DISABLED' } } }));
writeFileSync(file, JSON.stringify(doc)); await wait(700);
const e = await on();
console.log(`4 kill switch (state DISABLED): ${e.size} customers; staff: ${await flags.getBooleanValue(FLAG, false, { targetingKey: 'usr_staff_checkout_1' })}`);
await closeFeatureFlags();
