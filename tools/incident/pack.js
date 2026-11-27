#!/usr/bin/env node
/**
 * Part 39.1 — an INCIDENT PACK: what an on-call engineer has, in the order they get it, built from a failure-lab run
 * (labs/part-38/failure-lab.js --json run.json --logs run.log). The injected cause is NOT in the pack: no scenario
 * name, no step labels, no "what". Only symptoms and evidence.
 *
 *   node tools/incident/pack.js --run run.json --log run.log --ticket "Customer: my order says pending since 10:02"
 *        [--signals a,b] [--grep "pattern"] [--until 90] > pack.md
 *
 * Levels (each one a heading, so a reader can stop and think before the next):
 *   0  the page / ticket: alerts that would FIRE (condition true + its `for:`), and the customer's words
 *   1  the dashboards: checkout requests per minute-ish window, latency, orders by status over time
 *   2  the service signals the dashboards show for this area (--signals: columns of the run's samples)
 *   3  the logs: message counts per process (top 8) and a few lines matching --grep, secrets stripped
 */
import { readFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = new URL('../../', import.meta.url).pathname;
const seconds = (d) => { const m = /^(\d+)([smh])$/.exec(d ?? '0s'); return m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]] : 0; };
const REDACT = /("(?:paymentToken|token|authorization|contact_email|email|shippingAddress|password)"\s*:\s*)("[^"]*"|\{[^}]*\})/gi;

export function buildPack({ run, logLines = [], ticket, signals = [], grep, until = Infinity, windowS = 10 }) {
  const alerts = YAML.parse(readFileSync(`${ROOT}infrastructure/observability/alerts.yml`, 'utf8')).groups.flatMap((g) => g.rules).filter((r) => r.alert);
  const out = [];
  out.push('### Level 0 — the page');
  const fired = Object.entries(run.firstAlertConditionS ?? {})
    .map(([name, t]) => { const a = alerts.find((x) => x.alert === name); return { name, conditionAt: t, fireAt: t + seconds(a?.for), severity: a?.labels?.severity ?? '?', summary: a?.annotations?.summary ?? '' }; })
    .filter((a) => a.conditionAt <= until)
    .sort((a, b) => a.conditionAt - b.conditionAt);
  if (ticket) out.push(`- **Ticket:** ${ticket}`);
  if (!fired.length) out.push('- no alert condition became true');
  for (const a of fired) out.push(`- \`${a.name}\` (${a.severity}): condition true at t=${a.conditionAt} s, fires at t≈${a.fireAt} s — "${a.summary}"`);

  out.push('', '### Level 1 — the checkout dashboard', '', '```text', `${'t (s)'.padEnd(10)}${'requests'.padEnd(10)}${'statuses'.padEnd(26)}${'p50 ms'.padEnd(9)}p99 ms`);
  // the run JSON keeps phases, not single requests: they are shown as numbered windows, without their names
  // a window is shown only if it STARTED before `until` (its start: the first / last injected step of the run)
  const steps = (run.timeline ?? []).filter((e) => !String(e.what).startsWith('alert condition')).map((e) => e.t);
  const starts = [0, steps[0] ?? Infinity, steps.at(-1) ?? Infinity];
  let i = 0;
  for (const v of Object.values(run.phases ?? {})) {
    i += 1;
    if (!v.requests || starts[i - 1] > until) continue;
    out.push(`${`window ${i}`.padEnd(10)}${String(v.requests).padEnd(10)}${JSON.stringify(v.status).padEnd(26)}${String(v.p50Ms).padEnd(9)}${v.p99Ms}`);
  }
  out.push('```', '', 'Orders by status (every 5 s):', '', '```text');
  for (const s of run.samples.filter((x) => x.t % 5 === 0 && x.t <= until)) {
    const o = typeof s.orders === 'string' ? s.orders : Object.entries(s.orders ?? {}).map(([k, n]) => `${k} ${n}`).join(', ');
    out.push(`t=${String(s.t).padStart(3)}  ${o}`);
  }
  out.push('```');
  if (signals.length) {
    out.push('', '### Level 2 — the service dashboards', '', '```text', ['t'.padStart(4), ...signals.map((k) => k.padStart(20))].join(''));
    for (const s of run.samples.filter((x) => x.t % 5 === 0 && x.t <= until)) out.push([String(s.t).padStart(4), ...signals.map((k) => String(s[k] ?? '-').padStart(20))].join(''));
    out.push('```');
  }
  out.push('', '### Level 3 — the logs', '', '```text');
  // logs up to `until` too: t=0 is the first checkout the gateway logged (the run's traffic start, ± a few ms)
  const timeOf = (l) => Date.parse(/"time":"([^"]+)"/.exec(l)?.[1] ?? '');
  const first = logLines.find((l) => l.startsWith('api-gateway') && l.includes('"msg":"edge request"'));
  const t0 = first ? timeOf(first) : null;
  const visible = t0 && Number.isFinite(until) ? logLines.filter((l) => !(timeOf(l) > t0 + until * 1000)) : logLines;
  const counts = new Map();
  for (const l of visible) {
    const proc = l.slice(0, l.indexOf(' '));
    const m = /"msg":"([^"]*)"/.exec(l);
    const lvl = /"level":"([^"]*)"/.exec(l)?.[1] ?? '?';
    if (!m) continue;
    const k = `${proc.padEnd(26)} ${lvl.padEnd(6)} ${m[1].length > 110 ? `${m[1].slice(0, 110)}…` : m[1]}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const notable = [...counts.entries()].filter(([k]) => !/ info /.test(k)).sort((a, b) => b[1] - a[1]).slice(0, 8);
  for (const [k, n] of notable) out.push(`${String(n).padStart(6)}  ${k}`);
  if (!notable.length) out.push('(no warn or error lines)');
  out.push('```');
  if (grep) {
    const re = new RegExp(grep);
    const lines = visible.filter((l) => re.test(l)).slice(0, 3).map((l) => l.replace(REDACT, '$1"[redacted]"').replace(/"(time|env|service)":"[^"]*",?/g, ''));
    if (lines.length) out.push('', `Lines matching \`${grep}\` (first 3):`, '', '```text', ...lines, '```');
  }
  return out.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { run: { type: 'string' }, log: { type: 'string' }, ticket: { type: 'string' }, signals: { type: 'string', default: '' }, grep: { type: 'string' }, until: { type: 'string' } } });
  const run = JSON.parse(readFileSync(values.run, 'utf8'));
  const logLines = values.log && existsSync(values.log) ? readFileSync(values.log, 'utf8').split('\n').filter(Boolean) : [];
  console.log(buildPack({ run, logLines, ticket: values.ticket, signals: values.signals ? values.signals.split(',') : [], grep: values.grep, until: values.until ? Number(values.until) : Infinity }));
}
