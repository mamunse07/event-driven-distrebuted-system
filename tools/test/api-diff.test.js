// Part 36.1 — tools/api-diff.js: which OpenAPI changes break an existing client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { diffSpecs, checkVersion, lintSpec } from '../api-diff.js';

const order = (props, required = ['id', 'total']) => ({ type: 'object', required, properties: props });
const spec = ({ response = {}, request = {}, requestRequired = [], params = [], responses = {}, extraOps = {}, opExtra = {}, version = '1.0.0' } = {}) => ({
  openapi: '3.1.0', info: { title: 't', version },
  paths: {
    '/orders': {
      post: {
        parameters: params, ...opExtra,
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required: ['sku', ...requestRequired], properties: { sku: { type: 'string' }, ...request } } } } },
        responses: { 202: { description: 'ok', content: { 'application/json': { schema: order({ id: { type: 'string' }, total: { type: 'integer' }, ...response }) } } }, ...responses },
      },
    },
    ...extraOps,
  },
});
const today = new Date('2027-04-01T00:00:00Z');

test('additive: a new response field, an optional parameter, an error status — and a minor bump is required', () => {
  const r = diffSpecs(spec(), spec({ response: { currency: { type: 'string' } }, params: [{ name: 'dryRun', in: 'query', schema: { type: 'boolean' } }], responses: { 429: { description: 'x' } } }));
  assert.deepEqual(r.breaking, []);
  assert.equal(r.additive.length, 3);
  assert.match(checkVersion('1.0.0', '1.0.0', r)[0], /minor bump: 1\.0\.0 → 1\.1\.0/);
  assert.deepEqual(checkVersion('1.0.0', '1.1.0', r), []);
  assert.match(checkVersion('1.0.0', '2.0.0', r)[0], /a new major is a NEW document/);
});

test('a removed response field breaks readers — even when deprecated, until its sunset', () => {
  const old = spec({ response: { totalAmount: { type: 'integer', deprecated: true, 'x-removed-in': 'v2' } } });
  assert.match(diffSpecs(old, spec()).breaking[0], /field body\.totalAmount removed \(deprecated, but removed-in v2\)/);
  const withSunset = spec({ response: { totalAmount: { type: 'integer', deprecated: true, 'x-sunset': '2027-03-01' } } });
  assert.match(diffSpecs(withSunset, spec(), { today: new Date('2027-02-01') }).breaking[0], /its sunset has not come/);
  const after = diffSpecs(withSunset, spec(), { today });
  assert.deepEqual(after.breaking, []);
  assert.match(after.retired[0], /removed after its sunset/);
});

test('a request field becoming required breaks old clients — unless a deprecation of that shape has ended', () => {
  assert.match(diffSpecs(spec({ request: { expectedTotal: { type: 'integer' } } }), spec({ request: { expectedTotal: { type: 'integer' } }, requestRequired: ['expectedTotal'] })).breaking[0],
    /request body: reader requires "expectedTotal"/);
  const dep = { 'x-shopflow-deprecations': [{ feature: 'no-total', since: '2026-12-01', sunset: '2027-03-01', doc: 'd', allowsAfterSunset: ['requires "expectedTotal"'] }] };
  const old = spec({ request: { expectedTotal: { type: 'integer' } }, opExtra: dep });
  const next = spec({ request: { expectedTotal: { type: 'integer' } }, requestRequired: ['expectedTotal'] });
  assert.equal(diffSpecs(old, next, { today: new Date('2027-02-28') }).breaking.length, 1);
  const r = diffSpecs(old, next, { today });
  assert.deepEqual(r.breaking, []);
  assert.match(r.retired[0], /allowed: deprecation "no-total" ended/);
});

test('enums: a new value is fine where the server reads, breaking where clients read', () => {
  const status = (values) => ({ status: { type: 'string', enum: values } });
  assert.match(diffSpecs(spec({ response: status(['A', 'B']) }), spec({ response: status(['A', 'B', 'C']) })).breaking[0], /"C", not in reader enum/);
  assert.deepEqual(diffSpecs(spec({ request: status(['A', 'B']) }), spec({ request: status(['A', 'B', 'C']) })).breaking, []);
  assert.match(diffSpecs(spec({ request: status(['A', 'B']) }), spec({ request: status(['A']) })).breaking[0], /"B", not in reader enum/);
});

test('type changes, removed operations, new required parameters, removed success statuses', () => {
  assert.match(diffSpecs(spec(), spec({ response: { total: { type: 'string' } } })).breaking[0], /writer may send string/);
  const withGet = spec({ extraOps: { '/orders/{id}': { get: { responses: { 200: { description: 'ok' } } } } } });
  assert.match(diffSpecs(withGet, spec()).breaking[0], /GET \/orders\/\{id\}: operation removed/);
  const retiredGet = spec({ extraOps: { '/orders/{id}': { get: { deprecated: true, 'x-sunset': '2027-03-01', responses: { 200: { description: 'ok' } } } } } });
  assert.match(diffSpecs(retiredGet, spec(), { today }).retired[0], /removed after its sunset/);
  assert.match(diffSpecs(spec(), spec({ params: [{ name: 'X-Tenant', in: 'header', required: true, schema: { type: 'string' } }] })).breaking[0], /new REQUIRED parameter header:x-tenant/);
  const two = spec({ responses: { 200: { description: 'sync' } } });
  assert.match(diffSpecs(two, spec()).breaking[0], /response 200 removed/);
});

test('lint: a deprecation needs an end; an end that has passed fails the build', () => {
  const d = (extra) => spec({ response: { totalAmount: { type: 'integer', deprecated: true, ...extra } } });
  assert.match(lintSpec(d({})).errors[0], /deprecated without x-sunset or x-removed-in/);
  assert.deepEqual(lintSpec(d({ 'x-removed-in': 'v2' }), { today }).errors, []);
  assert.match(lintSpec(d({ 'x-sunset': '2027-03-01' }), { today }).errors[0], /has passed — remove it now/);
  assert.match(lintSpec(d({ 'x-sunset': '2027-04-20' }), { today }).warnings[0], /within 30 days/);
  const short = spec({ opExtra: { 'x-shopflow-deprecations': [{ feature: 'f', since: '2027-01-01', sunset: '2027-02-01', doc: 'd' }] } });
  assert.match(lintSpec(short, { today: new Date('2026-12-01') }).errors[0], /less than 90 days/);
});

test('the real order-service contract: Part 35 → Part 36 is additive, version 1.0.0 → 1.1.0', () => {
  const old = YAML.parse(execFileSync('git', ['show', '812b554:docs/api/order-service.openapi.yaml'], { encoding: 'utf8' }));
  const now = YAML.parse(execFileSync('cat', ['docs/api/order-service.openapi.yaml'], { encoding: 'utf8' }));
  const r = diffSpecs(old, now, { today: new Date('2026-11-26') });
  assert.deepEqual(r.breaking, []);
  assert.ok(r.additive.some((a) => /new optional parameter query:status/.test(a)));
  assert.deepEqual(checkVersion(old.info.version, now.info.version, r), []);
  assert.deepEqual(lintSpec(now, { today: new Date('2026-11-26') }).errors, []);
});
