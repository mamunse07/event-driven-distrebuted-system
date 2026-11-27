#!/usr/bin/env node
/**
 * Error-budget report (Part 30.2): for every SLO in slos.yaml, from Prometheus (slo-rules.yml must be loaded):
 *   SLI over 28 d, budget remaining, burn rate now (1 h) and over 6 h, and what the policy says.
 *
 *   PROMETHEUS_URL=http://localhost:9090 node tools/error-budget.js        (npm run slo:budget)
 * The policy (docs/architecture/slo.md §3) is applied mechanically here so the release pipeline (Part 35)
 * can ask the same question: `--gate` exits 1 when any SLO's budget is exhausted.
 */
import { readFileSync } from 'node:fs';
import YAML from 'yaml';

const spec = YAML.parse(readFileSync(new URL('../infrastructure/observability/slos.yaml', import.meta.url), 'utf8'));

export function policy(remaining) {
  if (remaining === null || Number.isNaN(remaining)) return 'no data';
  if (remaining <= 0) return 'EXHAUSTED: freeze feature releases; reliability work only';
  if (remaining < 0.25) return 'LOW: releases need the SLO owner\'s approval';
  if (remaining < 0.5) return 'watch: review the top budget consumers this week';
  return 'ok';
}

export async function budgetReport(promUrl) {
  const q = async (expr) => {
    const r = await (await fetch(`${promUrl}/api/v1/query?query=${encodeURIComponent(expr)}`)).json();
    return Object.fromEntries((r.data?.result ?? []).map((x) => [x.metric.slo, Number(x.value[1])]));
  };
  const [e28, rem, e1h, e6h] = await Promise.all([
    q('slo:sli_error:ratio_rate28d'), q('slo:error_budget_remaining:ratio'),
    q('slo:sli_error:ratio_rate1h'), q('slo:sli_error:ratio_rate6h'),
  ]);
  return spec.slos.map((s) => {
    const allowed = 1 - s.objective;
    const val = (m) => (m[s.name] === undefined || Number.isNaN(m[s.name]) ? null : m[s.name]);
    return {
      slo: s.name,
      objective: `${(s.objective * 100).toFixed(1)} %`,
      'SLI 28d': val(e28) === null ? '—' : `${((1 - val(e28)) * 100).toFixed(3)} %`,
      'budget left': val(rem) === null ? '—' : `${Math.round(val(rem) * 100)} %`,
      'burn 1h': val(e1h) === null ? '—' : +(val(e1h) / allowed).toFixed(1),
      'burn 6h': val(e6h) === null ? '—' : +(val(e6h) / allowed).toFixed(1),
      policy: policy(val(rem)),
    };
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const rows = await budgetReport(process.env.PROMETHEUS_URL ?? 'http://localhost:9090');
  console.table(rows);
  if (process.argv.includes('--gate') && rows.some((r) => r.policy.startsWith('EXHAUSTED'))) process.exit(1);
}
