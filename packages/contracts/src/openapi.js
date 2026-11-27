import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import YAML from 'yaml';

/**
 * Part 36.1 — PROVIDER verification of an HTTP contract: does what the service really answers match its
 * OpenAPI document? Part 14 did this for messages (producer contract tests); an OpenAPI file nobody checks
 * drifts from the code within weeks, and then every client and every breaking-change check reads fiction.
 *
 *   const contract = loadOpenApiContract('docs/api/order-service.openapi.yaml');
 *   contract.check(response)        // a supertest response; throws with every mismatch
 *   contract.uncovered()            // operations and statuses no test has exercised yet
 *
 * Checked: the path + method is documented; the status is documented for it; the content type is one the
 * document lists; the body validates (OpenAPI 3.1 = JSON Schema 2020-12); every header the document marks
 * `required: true` is present.
 */
export function loadOpenApiContract(file) {
  const spec = YAML.parse(readFileSync(file, 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });   // strict off: OpenAPI's `example`, `x-*`
  addFormats(ajv);
  ajv.addSchema(spec, 'spec');

  const operations = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      if (!item[method]) continue;
      const re = new RegExp(`^${path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}|\{[^}]+\}/g, '[^/]+')}$`);
      operations.push({ path, method, re, op: item[method] });
    }
  }
  const covered = new Set();
  const pointer = (...parts) => parts.map((p) => String(p).replaceAll('~', '~0').replaceAll('/', '~1')).join('/');
  const resolve = (obj) => {
    let o = obj;
    while (o?.$ref) o = o.$ref.split('/').slice(1).reduce((acc, k) => acc[k.replaceAll('~1', '/').replaceAll('~0', '~')], spec);
    return o;
  };

  return {
    spec,
    check(res, { method = res.req?.method, path = res.req?.path } = {}) {
      const urlPath = new URL(path, 'http://x').pathname;
      const m = method.toLowerCase();
      const entry = operations.find((o) => o.method === m && o.re.test(urlPath));
      const problems = [];
      if (!entry) throw new Error(`contract: ${method} ${urlPath} is not documented`);
      const status = String(res.status);
      const responseRef = entry.op.responses?.[status] ? status : entry.op.responses?.default ? 'default' : null;
      if (!responseRef) throw new Error(`contract: ${method} ${entry.path} answered ${status}, which is not documented`);
      covered.add(`${m} ${entry.path} ${status}`);
      const response = resolve(entry.op.responses[responseRef]);
      for (const [name, h] of Object.entries(response.headers ?? {})) {
        if (resolve(h).required && res.headers[name.toLowerCase()] === undefined) problems.push(`required header ${name} is missing`);
      }
      const contentType = (res.headers['content-type'] ?? '').split(';')[0];
      const content = response.content ?? {};
      if (Object.keys(content).length) {
        if (!content[contentType]) problems.push(`content type ${contentType || '(none)'} is not one of ${Object.keys(content).join(', ')}`);
        else {
          const base = entry.op.responses[responseRef].$ref
            ? `${entry.op.responses[responseRef].$ref.slice(1)}`
            : `/${pointer('paths', entry.path, m, 'responses', responseRef)}`;
          const validate = ajv.getSchema(`spec#${base}/content/${pointer(contentType)}/schema`);
          if (!validate(res.body)) problems.push(...validate.errors.map((e) => `body${e.instancePath} ${e.message}${e.params?.additionalProperty ? ` (${e.params.additionalProperty})` : ''}`));
        }
      }
      if (problems.length) throw new Error(`contract: ${method} ${entry.path} ${status}:\n  ${problems.join('\n  ')}`);
    },
    /** documented (operation, status) pairs that no check() has seen */
    uncovered({ ignore = [] } = {}) {
      const out = [];
      for (const o of operations) {
        for (const status of Object.keys(o.op.responses ?? {})) {
          const key = `${o.method} ${o.path} ${status}`;
          if (!covered.has(key) && !ignore.includes(key)) out.push(key);
        }
      }
      return out;
    },
  };
}
