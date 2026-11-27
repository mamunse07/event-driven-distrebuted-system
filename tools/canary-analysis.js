#!/usr/bin/env node
/**
 * Part 35.5 — automated canary analysis: is the canary worse than the stable pods, right now?
 *
 *   node tools/canary-analysis.js --prometheus http://prometheus.monitoring:9090 --service order-service \
 *        [--window 5m] [--checks 3 --interval 60] [--min-requests 200] \
 *        [--max-error-delta 0.01] [--max-p99-ratio 1.25] [--min-p99-delta-ms 25]
 *
 * Compares the canary with the stable pods OF THE SAME SERVICE, at the same time, under the same traffic
 * (Prometheus label `track`, from the pod label — Part 32.8), using the RED metric every service exports:
 *   http_server_request_duration_seconds{service, route, method, status_class}   (Part 29.3)
 *
 * One check:
 *   inconclusive  the canary served fewer than --min-requests in the window (no verdict on noise)
 *   fail          canary error ratio − stable error ratio > --max-error-delta, AND the difference is
 *                 significant (one-sided two-proportion z-test, z > 2.33 ≈ 99 %): a few unlucky 5xx do not fail it
 *   fail          canary p99 > stable p99 × --max-p99-ratio AND by more than --min-p99-delta-ms
 *   pass          otherwise
 * --checks N: N checks --interval seconds apart; the first fail stops (abort), pass needs N passes.
 * Exit code: 0 pass (promote), 1 fail (abort + roll back), 2 inconclusive (hold — do not promote).
 */
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULTS = { window: '5m', minRequests: 200, maxErrorDelta: 0.01, maxP99Ratio: 1.25, minP99DeltaMs: 25, z: 2.33 };

/** The PromQL of one check — kept here, in one place, so it can be reviewed and tested. */
export function queries(service, window) {
  const sel = `service="${service}",track=~"stable|canary"`;
  return {
    requests: `sum by (track) (increase(http_server_request_duration_seconds_count{${sel}}[${window}]))`,
    errors: `sum by (track) (increase(http_server_request_duration_seconds_count{${sel},status_class="5xx"}[${window}]))`,
    p99: `histogram_quantile(0.99, sum by (track, le) (rate(http_server_request_duration_seconds_bucket{${sel}}[${window}])))`,
  };
}

async function promQuery(prometheus, query, fetchImpl) {
  const res = await fetchImpl(`${prometheus}/api/v1/query?query=${encodeURIComponent(query)}`);
  if (!res.ok) throw new Error(`Prometheus ${res.status} for ${query}`);
  const body = await res.json();
  if (body.status !== 'success') throw new Error(`Prometheus: ${body.error ?? 'query failed'}`);
  return Object.fromEntries(body.data.result.map((r) => [r.metric.track, Number(r.value[1])]));
}

/** One-sided two-proportion z statistic: how sure are we that p(canary) > p(stable)? */
export function zScore(errC, nC, errS, nS) {
  if (nC === 0 || nS === 0) return 0;
  const p = (errC + errS) / (nC + nS);
  const se = Math.sqrt(p * (1 - p) * (1 / nC + 1 / nS));
  return se === 0 ? 0 : (errC / nC - errS / nS) / se;
}

/** Pure: the measurements of one window → a verdict with its reasons. */
export function judge(m, t = DEFAULTS) {
  const nC = m.requests.canary ?? 0;
  const nS = m.requests.stable ?? 0;
  const eC = m.errors.canary ?? 0;
  const eS = m.errors.stable ?? 0;
  const ratio = (e, n) => (n > 0 ? e / n : 0);
  const out = {
    requests: { canary: Math.round(nC), stable: Math.round(nS) },
    errorRatio: { canary: +ratio(eC, nC).toFixed(4), stable: +ratio(eS, nS).toFixed(4) },
    p99Ms: { canary: ms(m.p99.canary), stable: ms(m.p99.stable) },
    reasons: [],
  };
  if (nC < t.minRequests || nS < t.minRequests) {
    out.verdict = 'inconclusive';
    out.reasons.push(`too little traffic: canary ${Math.round(nC)}, stable ${Math.round(nS)} requests (< ${t.minRequests})`);
    return out;
  }
  const delta = ratio(eC, nC) - ratio(eS, nS);
  const z = zScore(eC, nC, eS, nS);
  out.z = +z.toFixed(2);
  if (delta > t.maxErrorDelta && z > t.z) {
    out.reasons.push(`error ratio ${(100 * ratio(eC, nC)).toFixed(2)} % vs stable ${(100 * ratio(eS, nS)).toFixed(2)} % (z = ${z.toFixed(1)})`);
  }
  const [pC, pS] = [out.p99Ms.canary, out.p99Ms.stable];
  if (Number.isFinite(pC) && Number.isFinite(pS) && pC > pS * t.maxP99Ratio && pC - pS > t.minP99DeltaMs) {
    out.reasons.push(`p99 ${pC} ms vs stable ${pS} ms (> ×${t.maxP99Ratio} and > +${t.minP99DeltaMs} ms)`);
  }
  out.verdict = out.reasons.length ? 'fail' : 'pass';
  return out;
}
function ms(seconds) { return Number.isFinite(seconds) ? Math.round(seconds * 1000 * 10) / 10 : NaN; }

/** One check against a live Prometheus. */
export async function measure({ prometheus, service, window }, fetchImpl = fetch) {
  const q = queries(service, window);
  const [requests, errors, p99] = await Promise.all([q.requests, q.errors, q.p99].map((x) => promQuery(prometheus, x, fetchImpl)));
  return { requests, errors, p99 };
}

/** N checks; the first fail aborts. Returns the overall verdict and every check. */
export async function analyse({ prometheus, service, window, checks = 1, intervalS = 60, thresholds = DEFAULTS, fetchImpl = fetch, log = () => {} }) {
  const history = [];
  for (let i = 0; i < checks; i += 1) {
    if (i > 0) await sleep(intervalS * 1000);
    let result;
    try {
      result = judge(await measure({ prometheus, service, window }, fetchImpl), thresholds);
    } catch (err) {
      // no metrics = no verdict = no promotion; never a pass, and not a "fail" of the canary either
      history.push({ verdict: 'inconclusive', reasons: [`metrics unavailable: ${err.cause?.message ?? err.message}`] });
      log(history.at(-1), i + 1);
      return { verdict: 'inconclusive', history };
    }
    history.push(result);
    log(result, i + 1);
    if (result.verdict === 'fail') return { verdict: 'fail', history };
  }
  return { verdict: history.every((h) => h.verdict === 'pass') ? 'pass' : 'inconclusive', history };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
  const thresholds = {
    ...DEFAULTS,
    minRequests: Number(opt('--min-requests', DEFAULTS.minRequests)),
    maxErrorDelta: Number(opt('--max-error-delta', DEFAULTS.maxErrorDelta)),
    maxP99Ratio: Number(opt('--max-p99-ratio', DEFAULTS.maxP99Ratio)),
    minP99DeltaMs: Number(opt('--min-p99-delta-ms', DEFAULTS.minP99DeltaMs)),
  };
  const result = await analyse({
    prometheus: opt('--prometheus', 'http://localhost:9090'), service: opt('--service'), window: opt('--window', DEFAULTS.window),
    checks: Number(opt('--checks', 1)), intervalS: Number(opt('--interval', 60)), thresholds,
    log: (r, n) => console.error(!r.requests ? `check ${n}: ${r.verdict}  — ${r.reasons.join('; ')}` : `check ${n}: ${r.verdict}  canary ${r.requests.canary} req, ${(100 * r.errorRatio.canary).toFixed(2)} % 5xx, p99 ${r.p99Ms.canary} ms | stable ${r.requests.stable} req, ${(100 * r.errorRatio.stable).toFixed(2)} % 5xx, p99 ${r.p99Ms.stable} ms${r.reasons.length ? `  — ${r.reasons.join('; ')}` : ''}`),
  });
  console.log(JSON.stringify(result));
  process.exit({ pass: 0, fail: 1, inconclusive: 2 }[result.verdict]);
}
