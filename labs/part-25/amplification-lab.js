#!/usr/bin/env node
/**
 * Part 25.5–25.6 lab A — RETRY AMPLIFICATION, measured.
 *
 *   load ──▶ hop0 ──▶ hop1 ──▶ hop2 ──▶ leaf          (four real HTTP servers, real @shopflow/resilience clients)
 *
 * The leaf is either fully DOWN (503 on every request) or FLAKY (5 % random 503). We count how many
 * requests reach the leaf for 1 000 calls from the load generator, and how many calls succeed.
 *
 *   0. nobody retries (the baseline)
 *   1. every hop retries (maxAttempts 3), no budget        — what happens when each team "adds a retry"
 *   2. only the hop next to the leaf retries (Part 7 rule)
 *   3. rule 2 + a 10 % retry budget (Part 25.6)
 *
 * Circuit breakers are OFF here on purpose: we isolate the retry policy. (A breaker would also cut the
 * load on a fully-down leaf after ~10 calls — Part 7.5 — but only per instance and only after it opens.)
 *
 *   node labs/part-25/amplification-lab.js
 */
import express from 'express';
import { createResilientClient, deadline } from '@shopflow/resilience';

const CALLS = 1_000;
const CONCURRENCY = 20;

/** Deterministic PRNG so every run prints the same leaf behaviour. */
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const url = (s) => `http://127.0.0.1:${s.address().port}`;

async function run({ leafMode, retryAt, budget }) {
  const random = mulberry32(7);
  let leafHits = 0;
  const leaf = express();
  leaf.get('/work', (req, res) => {
    leafHits += 1;
    const fail = leafMode === 'down' || (leafMode === 'flaky' && random() < 0.05);
    return fail ? res.status(503).json({ title: 'UNAVAILABLE' }) : res.json({ ok: true });
  });
  const servers = [await listen(leaf)];
  const clients = [];
  let next = url(servers[0]);
  for (let hop = 2; hop >= 0; hop -= 1) {
    const c = createResilientClient({
      name: `hop${hop}->next`, baseUrl: next, timeoutMs: 1_000, deadlineMs: 5_000,
      maxAttempts: retryAt.includes(hop) ? 3 : 1, baseDelayMs: 2, maxDelayMs: 5, maxConcurrent: 64, maxQueue: 1_000,
      retryBudget: budget ? { ratio: 0.1, minPerSecond: 1 } : false, breaker: { enabled: false },
    });
    clients.push(c);
    const app = express();
    app.use((req, res, nxt) => { req.context = { requestId: 'r', correlationId: 'c' }; nxt(); });
    app.use(deadline({ defaultMs: 5_000 }));
    app.get('/work', async (req, res) => {
      try { await c.request({ path: '/work', context: req.context }); res.json({ ok: true }); } catch { res.status(503).json({ title: 'UPSTREAM' }); }
    });
    const s = await listen(app);
    servers.push(s);
    next = url(s);
  }
  // the load generator: CALLS requests, CONCURRENCY at a time, no retries of its own
  let ok = 0;
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < CALLS) {
      i += 1;
      const r = await fetch(`${next}/work`);
      await r.arrayBuffer();
      if (r.status === 200) ok += 1;
    }
  }));
  for (const c of clients) await c.close();
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  return { leafHits, ok };
}

const scenarios = [
  ['0. no retries anywhere', { retryAt: [], budget: false }],
  ['1. every hop retries ×3', { retryAt: [0, 1, 2], budget: false }],
  ['2. only the hop next to the leaf retries', { retryAt: [2], budget: false }],
  ['3. rule 2 + 10 % retry budget', { retryAt: [2], budget: true }],
];
const rows = [];
for (const leafMode of ['down', 'flaky']) {
  for (const [name, s] of scenarios) {
    const r = await run({ leafMode, ...s });
    rows.push({
      leaf: leafMode === 'down' ? 'DOWN (100 % 503)' : 'FLAKY (5 % 503)',
      policy: name,
      'requests at leaf': r.leafHits,
      'load ×': +(r.leafHits / CALLS).toFixed(2),
      'calls succeeded': `${((100 * r.ok) / CALLS).toFixed(1)} %`,
    });
  }
}
console.log(`A. ${CALLS} calls through load → hop0 → hop1 → hop2 → leaf (circuit breakers off)`);
console.table(rows);
