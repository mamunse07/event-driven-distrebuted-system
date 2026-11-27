/**
 * Schema compatibility for the JSON Schema subset ShopFlow uses:
 * type, properties, required, additionalProperties, enum, pattern, format, items,
 * minimum/maximum, minLength/maxLength, minItems/maxItems.
 *
 *   accepts(reader, writer) → reasons why SOME instance valid under `writer` would be
 *                              rejected by `reader` (empty list = reader accepts all writer data)
 *
 *   BACKWARD: the NEW schema can read data written with the OLD one   → accepts(new, old)
 *   FORWARD : the OLD schema can read data written with the NEW one   → accepts(old, new)
 *   FULL    : both
 *   *_TRANSITIVE: against every earlier version, not only the previous one
 *
 * Conservative by design: when unsure (unknown keyword changed), it reports an incompatibility.
 *
 * The OPEN CONTENT MODEL problem: our payload schemas allow extra properties (tolerant readers).
 * Strictly, old data could then carry ANY value under a name the new schema later defines — so even
 * adding an optional field would be "backward incompatible". We close that hole on the WRITE side:
 * producer contract tests validate STRICTLY (no undeclared properties, `validatePayload(..., { strict })`),
 * so the checker may assume writers send only declared fields (`closedWriters`, default true).
 * Be strict in what you send, tolerant in what you accept.
 */
const KNOWN = new Set(['$schema', '$id', 'title', 'description', 'type', 'properties', 'required',
  'additionalProperties', 'enum', 'pattern', 'format', 'items', 'minimum', 'maximum',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'default', 'examples']);

const typesOf = (s) => {
  if (s.enum) return new Set(s.enum.map((v) => (Number.isInteger(v) ? 'integer' : typeof v)));
  if (!s.type) return null;                                   // any
  const t = new Set(Array.isArray(s.type) ? s.type : [s.type]);
  if (t.has('number')) t.add('integer');
  return t;
};

export function accepts(reader, writer, path = '$', { closedWriters = true } = {}) {
  const out = [];
  const why = (msg) => out.push(`${path}: ${msg}`);
  if (reader === true || reader === undefined) return out;   // reader accepts anything
  if (writer === true || writer === undefined) writer = {};

  for (const k of [...Object.keys(reader), ...Object.keys(writer)]) {
    if (!KNOWN.has(k)) { why(`keyword "${k}" is not understood by the checker — review by hand`); return out; }
  }

  // types: every type the writer may produce must be allowed by the reader
  const rt = typesOf(reader);
  const wt = typesOf(writer);
  if (rt) {
    if (!wt) why(`writer allows any type, reader only ${[...rt]}`);
    else for (const t of wt) if (!rt.has(t) && !(t === 'integer' && rt.has('number'))) why(`writer may send ${t}, reader accepts ${[...rt]}`);
  }
  // enum: reader's enum must contain every writer value
  if (reader.enum) {
    if (!writer.enum) why(`reader restricts to enum ${JSON.stringify(reader.enum)}, writer does not`);
    else for (const v of writer.enum) if (!reader.enum.includes(v)) why(`writer may send ${JSON.stringify(v)}, not in reader enum`);
  }
  // string constraints
  if (reader.pattern && reader.pattern !== writer.pattern) why(`reader requires pattern ${reader.pattern}${writer.pattern ? `, writer uses ${writer.pattern}` : ''}`);
  if (reader.format && reader.format !== writer.format) why(`reader requires format ${reader.format}`);
  const tighter = (k, cmp) => {
    if (reader[k] === undefined) return;
    if (writer[k] === undefined || cmp(reader[k], writer[k])) why(`reader ${k} ${reader[k]} is stricter than writer ${writer[k] ?? '(none)'}`);
  };
  tighter('minimum', (r, w) => r > w);
  tighter('minLength', (r, w) => r > w);
  tighter('minItems', (r, w) => r > w);
  tighter('maximum', (r, w) => r < w);
  tighter('maxLength', (r, w) => r < w);
  tighter('maxItems', (r, w) => r < w);

  // objects
  if ((rt?.has('object') ?? false) || reader.properties) {
    const rProps = reader.properties ?? {};
    const wProps = writer.properties ?? {};
    const wRequired = new Set(writer.required ?? []);
    for (const field of reader.required ?? []) {
      if (!wRequired.has(field)) why(`reader requires "${field}", writer does not always send it`);
    }
    for (const [field, rSchema] of Object.entries(rProps)) {
      if (wProps[field]) out.push(...accepts(rSchema, wProps[field], `${path}.${field}`, { closedWriters }));
      else if (!closedWriters && writer.additionalProperties !== false) {
        // writer may send ANY value under this name as an extra property
        if (rSchema !== true && Object.keys(rSchema).some((k) => !['title', 'description', 'default', 'examples'].includes(k))) {
          why(`writer does not define "${field}" but allows extra properties; reader constrains it`);
        }
      }
    }
    if (reader.additionalProperties === false) {
      for (const field of Object.keys(wProps)) if (!rProps[field]) why(`writer may send "${field}", reader forbids extra properties`);
      if (!closedWriters && writer.additionalProperties !== false) why('reader forbids extra properties, writer allows them');
    }
  }
  // arrays
  if (reader.items || writer.items) out.push(...accepts(reader.items ?? true, writer.items ?? true, `${path}[]`, { closedWriters }));
  return out;
}

export const MODES = ['BACKWARD', 'FORWARD', 'FULL', 'BACKWARD_TRANSITIVE', 'FORWARD_TRANSITIVE', 'FULL_TRANSITIVE', 'NONE'];

/**
 * @param {object[]} history  schemas oldest → newest; the last one is the candidate
 * @returns {string[]} violations
 */
export function checkCompatibility(history, mode, options = {}) {
  if (!MODES.includes(mode)) throw new Error(`unknown compatibility mode ${mode}`);
  if (mode === 'NONE' || history.length < 2) return [];
  const candidate = history.at(-1);
  const earlier = mode.endsWith('_TRANSITIVE') ? history.slice(0, -1) : [history.at(-2)];
  const base = mode.replace('_TRANSITIVE', '');
  const out = [];
  for (const old of earlier) {
    const label = old.title ?? 'previous';
    if (base === 'BACKWARD' || base === 'FULL') out.push(...accepts(candidate, old, '$', options).map((r) => `BACKWARD vs ${label}: ${r}`));
    if (base === 'FORWARD' || base === 'FULL') out.push(...accepts(old, candidate, '$', options).map((r) => `FORWARD vs ${label}: ${r}`));
  }
  return out;
}
