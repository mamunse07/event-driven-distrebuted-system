/**
 * chaos-experiment — run one chaos experiment the disciplined way (Part 25.7):
 *
 *   1. STEADY STATE   a measurable definition of "healthy" (success rate, p99), from real traffic
 *   2. HYPOTHESIS     what we believe stays true while the fault is active, written down BEFORE running
 *   3. METHOD         phases: baseline → fault → recovery; the fault comes from a chaos proxy
 *   4. BLAST RADIUS   the load and the fault are scoped (one dependency, a fixed rate)
 *   5. ABORT          a guard checked every second; if it trips, the fault is removed at once
 *   6. RESULT         per-phase numbers and PASS/FAIL per hypothesis — a FAIL is a finding, not a failure
 *
 * Load is OPEN-LOOP (fixed arrival rate), like real users; latency is measured from the due time.
 *
 *   const result = await runExperiment({ title, rate, request, probe, phases, hypotheses, abortIf, rollback });
 */
import { setTimeout as sleep } from 'node:timers/promises';

const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : null);

export function summarise(samples) {
  const ms = samples.map((s) => s.ms);
  const ok = samples.filter((s) => s.ok).length;
  const byStatus = {};
  for (const s of samples) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
  return { requests: samples.length, successRate: samples.length ? ok / samples.length : 1, p50: pct(ms, 0.5), p99: pct(ms, 0.99), max: ms.length ? Math.max(...ms) : null, byStatus };
}

/**
 * @param {{ title: string, rate: number,
 *   request: () => Promise<{ ok: boolean, status: number|string }>,
 *   probe?: () => Promise<{ ok: boolean }>,
 *   phases: { name: string, durationMs: number, inject?: () => Promise<void>|void, observe?: () => object }[],
 *   hypotheses: { name: string, check: (byPhase: Record<string, object>) => boolean }[],
 *   abortIf?: (lastSecond: object, probeLastSecond: object) => string|null,
 *   rollback: () => Promise<void>|void }} experiment
 */
export async function runExperiment({ title, rate, request, probe, phases, hypotheses, abortIf, rollback }) {
  const byPhase = {};
  let aborted = null;
  try {
    for (const phase of phases) {
      if (aborted) break;
      await phase.inject?.();
      const samples = [];
      const probes = [];
      const pending = [];
      const start = performance.now();
      let n = 0;
      let nextGuard = start + 1_000;
      while (performance.now() - start < phase.durationMs) {
        const due = start + (n * 1000) / rate;
        n += 1;
        const wait = due - performance.now();
        if (wait > 1) await sleep(wait);
        pending.push(request().then(
          (r) => samples.push({ ...r, ms: performance.now() - due, at: performance.now() }),
          (err) => samples.push({ ok: false, status: err.name ?? 'error', ms: performance.now() - due, at: performance.now() }),
        ));
        if (probe && n % Math.max(1, Math.round(rate / 5)) === 0) {           // ~5 probes/s
          const p0 = performance.now();
          pending.push(probe().then((r) => probes.push({ ...r, ms: performance.now() - p0, at: performance.now() }), () => probes.push({ ok: false, ms: performance.now() - p0, at: performance.now() })));
        }
        if (abortIf && performance.now() >= nextGuard) {
          nextGuard += 1_000;
          const since = performance.now() - 1_000;
          const reason = abortIf(summarise(samples.filter((s) => s.at >= since)), summarise(probes.filter((s) => s.at >= since)));
          if (reason) { aborted = `${phase.name}: ${reason}`; break; }
        }
      }
      await Promise.all(pending);
      const tail = samples.filter((s) => s.at >= performance.now() - Math.min(3_000, phase.durationMs / 2));
      byPhase[phase.name] = { ...summarise(samples), last3s: summarise(tail), probe: summarise(probes), ...(phase.observe?.() ?? {}) };
    }
  } finally {
    await rollback();                                          // the fault never outlives the experiment
  }
  const verdicts = hypotheses.map((h) => {
    let pass = false;
    try { pass = !aborted && h.check(byPhase); } catch { pass = false; }
    return { hypothesis: h.name, result: pass ? 'PASS' : 'FAIL' };
  });
  return { title, byPhase, verdicts, aborted };
}
