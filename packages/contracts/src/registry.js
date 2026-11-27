import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

/**
 * The REPO is the schema registry (ADR-015):
 *   schemas/<kind>/<MessageType>.v<major>.json   — one file per published major version
 *   schemas.lock.json                            — sha256 of every published file: published = immutable
 * Compatibility between versions and against the lock is checked in CI (test/contracts.test.js).
 */
const ROOT = new URL('../schemas/', import.meta.url);
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const FILE = /^(?<type>[A-Z][A-Za-z]+)\.v(?<version>\d+)\.json$/;

function load() {
  const entries = [];
  for (const kind of ['events', 'commands']) {
    for (const file of readdirSync(new URL(`${kind}/`, ROOT))) {
      const m = FILE.exec(file);
      if (!m) throw new Error(`unexpected file in schemas/${kind}: ${file}`);
      const text = readFileSync(new URL(`${kind}/${file}`, ROOT), 'utf8');
      entries.push({
        kind, type: m.groups.type, version: Number(m.groups.version), path: `schemas/${kind}/${file}`,
        schema: JSON.parse(text), sha256: createHash('sha256').update(text).digest('hex'),
      });
    }
  }
  return entries;
}

export const SCHEMAS = load();

/** The same schema with every object closed — "strict on write" for producer contract tests. */
function closed(schema) {
  if (Array.isArray(schema)) return schema.map(closed);
  if (!schema || typeof schema !== 'object') return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, closed(v)]));
  if (out.type === 'object' && out.properties) out.additionalProperties = false;
  if (out.$id) out.$id = out.$id.replace(/\.json$/, '.strict.json');
  return out;
}
const validators = new Map(SCHEMAS.map((s) => [`${s.type}@${s.version}`, ajv.compile(s.schema)]));
const strictValidators = new Map(SCHEMAS.map((s) => [`${s.type}@${s.version}`, ajv.compile(closed(s.schema))]));

export function getSchema(type, version) {
  return SCHEMAS.find((s) => s.type === type && s.version === version) ?? null;
}

export function versionsOf(type) {
  return SCHEMAS.filter((s) => s.type === type).map((s) => s.version).sort((a, b) => a - b);
}

/**
 * @param {{ strict?: boolean }} options  strict = no undeclared properties (producers' side)
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validatePayload(type, version, payload, { strict = false } = {}) {
  const validate = (strict ? strictValidators : validators).get(`${type}@${version}`);
  if (!validate) return { valid: false, errors: [`no contract for ${type} v${version}`] };
  const valid = validate(payload);
  return { valid, errors: valid ? [] : validate.errors.map((e) => `${e.instancePath || '(root)'} ${e.message}`) };
}

/** PRODUCER-side check: the payload must match its declared version STRICTLY (no undeclared fields). */
export function assertEnvelopeMatchesContract(envelope) {
  const type = envelope.eventType ?? envelope.messageType;
  const version = envelope.eventVersion ?? envelope.messageVersion ?? 1;
  const { valid, errors } = validatePayload(type, version, envelope.payload, { strict: true });
  if (!valid) throw new Error(`${type} v${version} breaks its contract: ${errors.join('; ')}`);
  return envelope;
}
