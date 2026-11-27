#!/usr/bin/env node
/**
 * Part 25.3 / 25.5 / 25.6 lab B — OVERLOAD: congestion collapse, and two ways out.
 *
 *   open-loop load ──▶ front (an order-service-like hop) ──▶ leaf (4 workers × 25 ms = 160 req/s)
 *
 * The leaf's capacity is a POOL (4 "connections", like a database pool), each job takes 25 ms.
 * The load generator sends at a FIXED RATE — 2× capacity for 4 s — whether or not answers come back
 * (open loop, like real users; a closed loop that waits for each answer would slow itself down and
 * hide the problem: "coordinated omission"). The client gives up after 500 ms (the gateway timeout).
 * Latency is measured from the moment each request was DUE, not when it was finally sent.
 *
 *   a. no protection          — every request queues at the leaf, FIFO
 *   b. deadline propagation   — the client's 500 ms travels as x-timeout-ms; when a queued job reaches a
 *                               worker, the leaf skips it if it can no longer FINISH in time (Part 25.6)
 *   c. load shedding          — the leaf accepts at most 8 in flight (Little: 160/s × 50 ms), the rest
 *                               get 503 at once (Part 25.3)
 *
 *   node labs/part-25/overload-lab.js
 */
import express from 'express';
import { Agent, fetch } from 'undici';
import { setTimeout as sleep } from 'node:timers/promises';
import { createResilientClient, deadline, loadShedder } from '@shopflow/resilience';

const WORKERS = 4;
const SERVICE_MS = 25;
const CAPACITY = (WORKERS * 1000) / SERVICE_MS;          // 160 req/s
const RATE = 2 * CAPACITY;                                // offered load
const DURATION_MS = 4_000;
const CLIENT_TIMEOUT_MS = 500;

const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : null);

/** A FIFO pool of WORKERS slots. skipIfExpired: check the deadline when a job finally gets a slot. */
function createPool() {
  let busy = 0;
  const queue = [];
  const stats = { done: 0, doneTooLate: 0, skippedExpired: 0, lastDoneAt: 0 };
  const take = () => new Promise((resolve) => { if (busy < WORKERS) { busy += 1; resolve(); } else queue.push(resolve); });
  const give = () => { const next = queue.shift(); if (next) next(); else busy -= 1; };
  return {
    stats,
    async run({ deadlineAt, clientGaveUpAt, skipIfExpired }) {
      await take();
      try {
        // not "has the deadline passed?" but "can this job still FINISH before it?"
        if (skipIfExpired && Date.now() + SERVICE_MS > deadlineAt) { stats.skippedExpired += 1; return false; }
        await sleep(SERVICE_MS);
        stats.done += 1;
        stats.lastDoneAt = Date.now();
        if (Date.now() > clientGaveUpAt) stats.doneTooLate += 1;           // work for nobody
        return true;
      } finally { give(); }
    },
  };
}

async function scenario({ propagate, shed }) {
  const pool = createPool();
  const leaf = express();
  const shedder = shed ? loadShedder({ maxInFlight: 8, retryAfterS: 1 }) : null;
  if (shedder) leaf.use(shedder);
  leaf.use((req, res, next) => { req.context = {}; next(); });
  if (propagate) leaf.use(deadline({ defaultMs: 10_000 }));
  leaf.get('/work', async (req, res) => {
    const gaveUp = Number(req.get('x-client-gave-up-at'));
    const ok = await pool.run({ deadlineAt: req.deadline ?? Infinity, clientGaveUpAt: gaveUp, skipIfExpired: propagate });
    if (!ok) return res.status(504).json({ title: 'DEADLINE_EXCEEDED' });
    return res.json({ ok: true });
  });
  const leafServer = await listen(leaf);

  const toLeaf = createResilientClient({
    name: 'leaf', baseUrl: `http://127.0.0.1:${leafServer.address().port}`, timeoutMs: 10_000, deadlineMs: 10_000,
    maxAttempts: 1, maxConcurrent: 1_000, maxQueue: 0, breaker: { enabled: false }, retryBudget: false,
  });
  const front = express();
  front.use((req, res, next) => { req.context = { requestId: 'r', correlationId: 'c' }; next(); });
  front.use(deadline({ defaultMs: 10_000 }));
  front.get('/work', async (req, res) => {
    try {
      // without propagation the front still has its own (long) deadline and sends it on; the leaf ignores it
      await toLeaf.request({ path: '/work', headers: { 'x-client-gave-up-at': req.get('x-client-gave-up-at') }, context: propagate ? req.context : undefined });
      res.json({ ok: true });
    } catch (err) {
      const timedOut = err.code === 'DEADLINE_EXCEEDED' || err.code === 'UPSTREAM_TIMEOUT';
      res.status(timedOut ? 504 : err.details?.status ?? 503).json({ title: err.code });
    }
  });
  const frontServer = await listen(front);
  const target = `http://127.0.0.1:${frontServer.address().port}/work`;

  // ---- open-loop load generator ----
  const dispatcher = new Agent({ connections: 2_000 });
  const results = [];
  const start = performance.now();
  const total = Math.round((RATE * DURATION_MS) / 1000);
  const inflight = [];
  for (let n = 0; n < total; n += 1) {
    const due = start + (n * 1000) / RATE;
    const wait = due - performance.now();
    if (wait > 1) await sleep(wait);
    const gaveUpAt = Date.now() + CLIENT_TIMEOUT_MS;
    inflight.push((async () => {
      try {
        const r = await fetch(target, {
          dispatcher, signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS),
          // like the gateway: the deadline we hand on = our timeout − DEADLINE_MARGIN_MS (100 ms)
          headers: { 'x-timeout-ms': String(CLIENT_TIMEOUT_MS - 100), 'x-client-gave-up-at': String(gaveUpAt) },
        });
        await r.arrayBuffer();
        results.push({ status: r.status, ms: performance.now() - due });
      } catch (err) {
        if (err.name !== 'TimeoutError' && err.name !== 'AbortError') throw err;   // a harness bug must not look like a timeout
        results.push({ status: 'timeout', ms: CLIENT_TIMEOUT_MS });
      }
    })());
  }
  await Promise.all(inflight);
  const loadEnded = Date.now();
  // let the leaf drain, then see how long it kept working after the last client had given up
  for (let i = 0; i < 100; i += 1) { await sleep(100); if (Date.now() - pool.stats.lastDoneAt > 300) break; }

  const ok = results.filter((r) => r.status === 200);
  const okMs = ok.map((r) => r.ms);
  const row = {
    sent: total,
    'ok within 500 ms': ok.length,
    'goodput req/s': Math.round(ok.length / (DURATION_MS / 1000)),
    'client timeouts': results.filter((r) => r.status === 'timeout').length,
    '503 shed': results.filter((r) => r.status === 503).length,
    '504 expired': results.filter((r) => r.status === 504).length,
    'leaf skipped (expired)': pool.stats.skippedExpired,
    'ok p50 ms': okMs.length ? Math.round(pct(okMs, 0.5)) : '—',
    'ok p99 ms': okMs.length ? Math.round(pct(okMs, 0.99)) : '—',
    'leaf jobs done': pool.stats.done,
    'done for nobody': pool.stats.doneTooLate,
    'leaf busy after load ms': Math.max(0, pool.stats.lastDoneAt - loadEnded),
  };
  await toLeaf.close();
  shedder?.close();
  await dispatcher.close();
  for (const s of [frontServer, leafServer]) { s.closeAllConnections(); s.close(); }
  return row;
}

const rows = [];
for (const [name, s] of [['a. no protection', {}], ['b. deadline propagation', { propagate: true }], ['c. load shedding (8 in flight)', { shed: true }], ['d. b + c', { propagate: true, shed: true }]]) {
  rows.push({ scenario: name, ...(await scenario(s)) });
}
console.log(`B. Leaf capacity ${CAPACITY} req/s (${WORKERS} workers × ${SERVICE_MS} ms); open-loop load ${RATE} req/s for ${DURATION_MS / 1000} s; clients give up at ${CLIENT_TIMEOUT_MS} ms`);
console.table(rows);
