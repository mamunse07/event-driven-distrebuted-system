import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import YAML from 'yaml';
import {
  SCHEMAS, getSchema, versionsOf, validatePayload, accepts, checkCompatibility, createUpcaster, verifyLock, readLock,
} from '../src/index.js';

const catalog = YAML.parse(await readFile(new URL('../../../docs/architecture/catalog.yaml', import.meta.url), 'utf8'));

describe('contracts ↔ catalog', () => {
  it('every message in the catalog has a schema for the version it is produced at, and vice versa', () => {
    for (const [kind, messages] of [['events', catalog.events], ['commands', catalog.commands]]) {
      for (const [type, m] of Object.entries(messages)) {
        const version = m.version ?? 1;
        expect(getSchema(type, version), `${type} v${version}`).not.toBeNull();
        expect(getSchema(type, version).kind).toBe(kind);
      }
    }
    for (const s of SCHEMAS) expect(catalog.events[s.type] ?? catalog.commands[s.type], `${s.path} has no catalog entry`).toBeDefined();
  });

  it('payload schemas are tolerant readers: extra properties are always allowed (forward compatibility)', () => {
    for (const s of SCHEMAS) expect(s.schema.additionalProperties, s.path).not.toBe(false);
  });

  it('the lock file records every published schema and no change breaks its compatibility mode', () => {
    expect(verifyLock(catalog.policies)).toEqual([]);
  });
});

const base = {
  type: 'object',
  properties: { orderId: { type: 'string' }, reason: { enum: ['A', 'B'] }, qty: { type: 'integer', minimum: 1 } },
  required: ['orderId'],
  additionalProperties: true,
};
const change = (fn) => { const s = structuredClone(base); fn(s); return s; };
const mode = (next, m) => checkCompatibility([base, next], m);

describe('compatibility checker', () => {
  it('adding an OPTIONAL field is FULL compatible', () => {
    expect(mode(change((s) => { s.properties.note = { type: 'string' }; }), 'FULL')).toEqual([]);
  });

  it('…unless writers may send undeclared fields: the open-content-model problem', () => {
    const next = change((s) => { s.properties.note = { type: 'string' }; });
    expect(checkCompatibility([base, next], 'BACKWARD', { closedWriters: false }).join())
      .toMatch(/writer does not define "note" but allows extra properties/);
  });

  it('adding a REQUIRED field breaks BACKWARD (old data lacks it)', () => {
    const v = mode(change((s) => { s.properties.channel = { type: 'string' }; s.required.push('channel'); }), 'BACKWARD');
    expect(v.join()).toMatch(/requires "channel"/);
  });

  it('removing a required field breaks FORWARD (old readers still require it)', () => {
    const v = mode(change((s) => { s.required = []; }), 'FORWARD');
    expect(v.join()).toMatch(/requires "orderId"/);
  });

  it('adding an enum value breaks FORWARD; removing one breaks BACKWARD', () => {
    expect(mode(change((s) => { s.properties.reason.enum.push('C'); }), 'FORWARD').join()).toMatch(/"C", not in reader enum/);
    expect(mode(change((s) => { s.properties.reason.enum = ['A']; }), 'BACKWARD').join()).toMatch(/"B", not in reader enum/);
    expect(mode(change((s) => { s.properties.reason.enum.push('C'); }), 'BACKWARD')).toEqual([]);
  });

  it('tightening a constraint breaks BACKWARD; widening a type breaks FORWARD', () => {
    expect(mode(change((s) => { s.properties.qty.minimum = 5; }), 'BACKWARD').join()).toMatch(/minimum 5 is stricter/);
    expect(mode(change((s) => { s.properties.qty.type = ['integer', 'string']; }), 'FORWARD').join()).toMatch(/may send string/);
  });

  it('additionalProperties:false makes every new field a FORWARD break', () => {
    const closed = { ...base, additionalProperties: false };
    const next = { ...closed, properties: { ...closed.properties, note: { type: 'string' } } };
    expect(checkCompatibility([closed, next], 'FORWARD').join()).toMatch(/forbids extra properties/);
  });

  it('TRANSITIVE checks every earlier version, not just the previous one', () => {
    const v2 = change((s) => { s.properties.reason.enum = ['A', 'B', 'C']; });
    const v3 = change((s) => { s.properties.reason.enum = ['B', 'C']; });   // drops A: fine vs v2? no — v2 had A too
    expect(checkCompatibility([base, v2, v3], 'BACKWARD').join()).toMatch(/"A"/);
    expect(accepts(v3, v2).length).toBeGreaterThan(0);
  });

  it('OrderConfirmed v1 → v2 is a breaking change in both directions — hence a new major version', () => {
    const v = checkCompatibility([getSchema('OrderConfirmed', 1).schema, getSchema('OrderConfirmed', 2).schema], 'FULL');
    expect(v.some((x) => x.startsWith('BACKWARD'))).toBe(true);
    expect(v.some((x) => x.startsWith('FORWARD'))).toBe(true);
    expect(versionsOf('OrderConfirmed')).toEqual([1, 2]);
  });
});

describe('lock — the registry history', () => {
  const lock = readLock();
  const withChanged = (type, fn) => SCHEMAS.map((s) => (s.type === type && s.version === 1
    ? { ...s, schema: fn(structuredClone(s.schema)), sha256: 'changed' } : s));

  it('an additive change is accepted but must be recorded', () => {
    const schemas = withChanged('OrderCreated', (s) => { s.properties.salesChannel = { enum: ['web', 'app'] }; return s; });
    expect(verifyLock(catalog.policies, lock, schemas)).toEqual(['OrderCreated@1: compatible change not recorded yet (run: npm run contracts:lock)']);
  });

  it('a breaking edit of a published schema is rejected', () => {
    const schemas = withChanged('OrderCreated', (s) => { s.required.push('salesChannel'); s.properties.salesChannel = { type: 'string' }; return s; });
    const [problem] = verifyLock(catalog.policies, lock, schemas);
    expect(problem).toMatch(/OrderCreated@1: change is NOT FULL_TRANSITIVE — make it a new major version/);
    expect(problem).toMatch(/requires "salesChannel"/);
  });
});

describe('payload validation and upcasting', () => {
  it('strict (producer) validation rejects undeclared fields; tolerant (consumer) validation accepts them', () => {
    const p = { paymentId: 'p', orderId: 'o', reason: 'CARD_DECLINED', retryable: false, debug: 1 };
    expect(validatePayload('PaymentFailed', 1, p).valid).toBe(true);
    expect(validatePayload('PaymentFailed', 1, p, { strict: true }).errors.join()).toMatch(/must NOT have additional properties/);
  });

  it('validates payloads against a version', () => {
    expect(validatePayload('PaymentFailed', 1, { paymentId: 'p', orderId: 'o', reason: 'CARD_DECLINED', retryable: false }).valid).toBe(true);
    const bad = validatePayload('PaymentFailed', 1, { paymentId: 'p', orderId: 'o', reason: 'NOPE', retryable: false });
    expect(bad.errors.join()).toMatch(/reason must be equal to one of the allowed values/);
    expect(validatePayload('Nope', 1, {}).errors).toEqual(['no contract for Nope v1']);
  });

  it('upcasts OrderConfirmed v1 → v2, and the result satisfies the v2 contract', () => {
    const upcast = createUpcaster({
      OrderConfirmed: { 1: ({ totalAmount, currency, ...rest }) => ({ ...rest, total: { amountMinor: totalAmount, currency } }) },
    });
    const v1 = { eventType: 'OrderConfirmed', eventVersion: 1, payload: { orderId: 'o', customerId: 'c', paymentId: 'p', totalAmount: 1999, currency: 'EUR' } };
    const out = upcast(v1);
    expect(out).toMatchObject({ eventVersion: 2, payload: { total: { amountMinor: 1999, currency: 'EUR' } } });
    expect(validatePayload('OrderConfirmed', 2, out.payload).valid).toBe(true);
    expect(upcast(out)).toEqual(out);                                         // already latest: untouched
  });
});
