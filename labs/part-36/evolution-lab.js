// Part 36.1 / 36.6 lab — the life of three changes to the order contract, each step through the real gate
// (tools/api-diff.js, the CLI that CI runs). Phase documents are derived from docs/api/order-service.openapi.yaml.
//   node labs/part-36/evolution-lab.js [Part 35 version of the document — default: fixtures/order-service.openapi.part35.yaml]
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';

const ROOT = new URL('../../', import.meta.url).pathname;
const CURRENT = join(ROOT, 'docs/api/order-service.openapi.yaml');
const dir = mkdtempSync(join(tmpdir(), 'evolution-'));
const load = (f) => YAML.parse(readFileSync(f, 'utf8'));
const save = (name, doc) => { const f = join(dir, `${name}.yaml`); writeFileSync(f, YAML.stringify(doc)); return f; };
const gate = (title, oldFile, newFile, today) => {
  const r = spawnSync('node', [join(ROOT, 'tools/api-diff.js'), 'diff', oldFile, newFile, '--today', today], { encoding: 'utf8' });
  const lines = r.stdout.split('\n').slice(1).filter((l) => l && !l.includes('+ additive'));
  const additive = r.stdout.split('\n').filter((l) => l.includes('+ additive')).length;
  console.log(`\n${title}   [${today}]  → exit ${r.status}${r.status ? '  ✗ the PR cannot merge' : '  ✓'}`);
  for (const l of lines) console.log(`  ${l.trim().replaceAll(`${dir}/`, '')}`);
  if (additive) console.log(`  (+ ${additive} additive lines)`);
};
const v = (doc, version) => { doc.info.version = version; return doc; };
const part35 = process.argv[2] ?? join(ROOT, 'labs/part-36/fixtures/order-service.openapi.part35.yaml');
const now = load(CURRENT);

gate('A  Part 35 → Part 36 (this Part: filters, total, RateLimit fields, documented 400/403)', part35, CURRENT, '2026-11-26');

const b = structuredClone(now);
b.paths['/orders'].get.parameters.find((p) => p.name === 'cursor').schema.maxLength = 500;
gate('B  "documenting" the 500-character cursor limit the server has enforced since Part 5', CURRENT, save('b', v(b, '1.1.1')), '2026-11-26');

const c = structuredClone(now);
delete c.components.schemas.Order.properties.totalAmount;
c.components.schemas.Order.required = c.components.schemas.Order.required.filter((x) => x !== 'totalAmount');
gate('C  removing the deprecated totalAmount from v1', CURRENT, save('c', v(c, '1.2.0')), '2026-12-10');

const d = structuredClone(now);
d.components.schemas.PlaceOrderRequest.required.push('expectedTotalAmount');
gate('D1 expectedTotalAmount becomes required — two weeks BEFORE the sunset', CURRENT, save('d1', v(d, '1.2.0')), '2027-02-15');
gate('D2 the same PR on the sunset date, the deprecation entry still in the document', CURRENT, save('d2', v(structuredClone(d), '1.2.0')), '2027-03-01');
const d3 = structuredClone(d);
delete d3.paths['/orders'].post['x-shopflow-deprecations'];
gate('D3 … and with the entry removed (the contract step is complete)', CURRENT, save('d3', v(d3, '1.2.0')), '2027-03-01');
gate('D4 D3 again, but info.version left at 1.1.0', CURRENT, save('d4', v(structuredClone(d3), '1.1.0')), '2027-03-01');

// three months later: D3 is merged (the document is now 1.2.0), and the old RateLimit-* headers' sunset arrives
const d3File = save('d3', v(structuredClone(d3), '1.2.0'));
gate('E1 nothing changed, but time passed: the old RateLimit-* headers reach their sunset', d3File, save('e1', v(structuredClone(d3), '1.2.0')), '2027-06-02');
const e = structuredClone(d3);
for (const st of ['202', '429']) for (const h of ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset']) delete e.paths['/orders'].post.responses[st].headers[h];
for (const h of ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset']) delete e.components.headers[h];
gate('E2 removing them after the sunset', d3File, save('e2', v(e, '1.3.0')), '2027-06-02');
