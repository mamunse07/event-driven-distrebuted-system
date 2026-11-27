#!/usr/bin/env node
/**
 * Part 33 lab — the caller: order-service's price lookup client (@shopflow/resilience, Parts 7/25) driving
 * product-service at a FIXED rate (open loop: a slow upstream does not slow the offered load down).
 *
 *   node drive.js '{"baseUrl":"http://127.0.0.1:15001","rps":200,"seconds":10,"client":{...}}'
 *
 * client: order-service's settings by default (timeout 300 ms, deadline 700 ms, 2 attempts, retry budget 10 %,
 * breaker window 3 s); override per scenario. Prints one JSON line: outcomes, latency, who served, client stats.
 */
import { createResilientClient } from '@shopflow/resilience';
import { setTimeout as sleep } from 'node:timers/promises';

const opts = JSON.parse(process.argv[2] ?? '{}');
const { baseUrl = 'http://127.0.0.1:15001', rps = 100, seconds = 10, headers = {}, timeline = false } = opts;
const c = {
  timeoutMs: 300, deadlineMs: 700, maxAttempts: 2, retryBudget: { ratio: 0.1 }, breakerWindowMs: 3_000, ...opts.client,
};
const client = createResilientClient({
  name: 'product-service', baseUrl,
  timeoutMs: c.timeoutMs, deadlineMs: c.deadlineMs, maxAttempts: c.maxAttempts, retryBudget: c.retryBudget,
  maxConcurrent: 20, maxQueue: 40,
  breaker: c.breaker === false
    ? { enabled: false }
    : { rollingCountTimeout: c.breakerWindowMs, rollingCountBuckets: 10 },
});

const latencies = [];
const outcomes = {};
const servedBy = {};
const callerSeen = {};
const count = (map, key) => { map[key] = (map[key] ?? 0) + 1; };
const perSecond = [];                                // [{ ok, failed }] by the second a call STARTED
let start;

async function one() {
  const t0 = performance.now();
  const sec = (perSecond[Math.floor((t0 - start) / 1000)] ??= { ok: 0, failed: 0 });
  try {
    const res = await client.request({ path: '/internal/prices?skus=SKU-1', headers });
    count(outcomes, String(res.status));
    sec[res.status === 200 ? 'ok' : 'failed'] += 1;
    if (res.body?.servedBy) {
      count(servedBy, `${res.body.servedBy.track}/${res.body.servedBy.pod}`);
      count(callerSeen, res.body.servedBy.caller ?? 'none');
    }
  } catch (err) {
    sec.failed += 1;
    count(outcomes, err.code === 'UPSTREAM_ERROR' ? `UPSTREAM_ERROR_${err.details?.status}` : err.code ?? err.message);
  }
  latencies.push(performance.now() - t0);
}

const total = Math.round(rps * seconds);
start = performance.now();
const inflight = [];
for (let i = 0; i < total; i += 1) {
  const due = start + (i * 1000) / rps;
  const wait = due - performance.now();
  if (wait > 1) await sleep(wait);
  inflight.push(one());
}
await Promise.all(inflight);
const elapsed = (performance.now() - start) / 1000;
latencies.sort((a, b) => a - b);
const pct = (p) => +latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))].toFixed(2);
console.log(JSON.stringify({
  sent: total, seconds: +elapsed.toFixed(1), achievedRps: +(total / elapsed).toFixed(0), outcomes, servedBy, callerSeen,
  latencyMs: { p50: pct(0.5), p90: pct(0.9), p99: pct(0.99), max: pct(1) },
  client: { ...client.stats, circuit: client.circuitState },
  ...(timeline ? { okPerSecond: perSecond.map((b) => (b ? `${b.ok}/${b.ok + b.failed}` : '-')) } : {}),
}));
await client.close();
