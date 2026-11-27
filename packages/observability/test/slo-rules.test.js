import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { generate } from '../../../tools/slo-rules.js';

// Part 30: the committed slo-rules.yml is exactly what slos.yaml generates, and the burn-rate alerts behave as
// specified on synthetic series (promtool test rules — skipped when promtool is not installed).
const DIR = new URL('../../../infrastructure/observability/', import.meta.url);
const hasPromtool = (() => { try { execFileSync('promtool', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

describe('Part 30 SLO rules', () => {
  it('slo-rules.yml is generated from slos.yaml (run npm run slo:rules after editing slos.yaml)', () => {
    const spec = YAML.parse(readFileSync(new URL('slos.yaml', DIR), 'utf8'));
    expect(readFileSync(new URL('slo-rules.yml', DIR), 'utf8')).toBe(generate(spec));
  });

  it('a time-compressed copy for labs keeps the rule names and divides the windows', () => {
    const spec = YAML.parse(readFileSync(new URL('slos.yaml', DIR), 'utf8'));
    const scaled = generate(spec, { scale: 60 });
    expect(scaled).toContain('slo:sli_error:ratio_rate1h');                 // same names …
    expect(scaled).toContain('[60s]');                                       // … 1 h → 60 s
    expect(scaled).not.toContain('[1h]');
  });

  it.skipIf(!hasPromtool)('promtool: rules are valid and the burn-rate unit tests pass', () => {
    const dir = new URL('.', DIR).pathname;
    execFileSync('promtool', ['check', 'rules', 'slo-rules.yml', 'alerts.yml'], { cwd: dir, stdio: 'pipe' });
    const out = execFileSync('promtool', ['test', 'rules', 'tests/slo-test.yml', 'tests/error-budget-test.yml'], { cwd: dir, stdio: 'pipe' }).toString();
    expect(out).toContain('SUCCESS');
  }, 60_000);
});
