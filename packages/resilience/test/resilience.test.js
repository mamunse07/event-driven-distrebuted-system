// Part 25 — retry budget, deadline propagation, load shedding. Real HTTP and sockets; only the clock of
// the retry-budget unit tests is fake.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRetryBudget, createResilientClient, deadline, loadShedder, TIMEOUT_HEADER } from '../src/index.js';

describe('25.6 retry budget', () => {
  it('allows ratio × requests + floor retries per window, then refuses', () => {
    let t = 0;
    const b = createRetryBudget({ ratio: 0.1, minPerSecond: 0, windowMs: 10_000, now: () => t });
    for (let i = 0; i < 100; i += 1) b.recordRequest();
    const granted = Array.from({ length: 50 }, () => b.tryRetry()).filter(Boolean).length;
    expect(granted).toBe(10);
    t += 11_000;                                                    // the window slides past
    for (let i = 0; i < 20; i += 1) b.recordRequest();
    expect(b.tryRetry()).toBe(true);
    expect(b.tryRetry()).toBe(true);
    expect(b.tryRetry()).toBe(false);                               // 0.1 × 20 = 2
  });

  it('the floor lets a quiet client retry at all', () => {
    const b = createRetryBudget({ ratio: 0.1, minPerSecond: 1, windowMs: 10_000, now: () => 0 });
    b.recordRequest();
    expect(Array.from({ length: 20 }, () => b.tryRetry()).filter(Boolean)).toHaveLength(10);   // 1/s × 10 s
  });
});

let upstream;
let base;
const seen = { timeouts: [], hits: 0 };
let mode = 'ok';
beforeAll(async () => {
  const app = express();
  app.use(deadline({ defaultMs: 5_000 }));
  app.get('/thing', async (req, res) => {
    seen.hits += 1;
    seen.timeouts.push(Number(req.get(TIMEOUT_HEADER)));
    if (mode === 'down') return res.status(503).json({ title: 'DOWN' });
    if (mode === 'slow') {
      try { await sleep(300, null, { signal: req.deadlineSignal }); } catch { seen.aborted = (seen.aborted ?? 0) + 1; return res.end(); }
    }
    return res.json({ ok: true });
  });
  upstream = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  base = `http://127.0.0.1:${upstream.address().port}`;
});
afterAll(() => { upstream.closeAllConnections(); upstream.close(); });
afterEach(() => { mode = 'ok'; seen.timeouts = []; seen.hits = 0; seen.aborted = 0; });

const client = (o = {}) => createResilientClient({ name: 'up', baseUrl: base, timeoutMs: 1_000, deadlineMs: 2_000, baseDelayMs: 1, maxDelayMs: 2, ...o });

describe('25.6 deadline propagation', () => {
  it('sends the upstream only the time the caller has left', async () => {
    const c = client();
    await c.request({ path: '/thing', context: { requestId: 'r', correlationId: 'c', deadline: Date.now() + 250 } });
    expect(seen.timeouts[0]).toBeGreaterThan(200);
    expect(seen.timeouts[0]).toBeLessThanOrEqual(250);              // not our own 1 000 ms
    await c.close();
  });

  it('an expired caller deadline fails before any network call and never trips the circuit', async () => {
    const c = client({ breaker: { volumeThreshold: 1 } });
    for (let i = 0; i < 5; i += 1) {
      await expect(c.request({ path: '/thing', context: { requestId: 'r', correlationId: 'c', deadline: Date.now() - 1 } }))
        .rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    }
    expect(seen.hits).toBe(0);
    expect(c.circuitState).toBe('closed');
    await c.close();
  });

  it('server side: an already-expired header gets 504 without running the handler; work is aborted at the deadline', async () => {
    const expired = await fetch(`${base}/thing`, { headers: { [TIMEOUT_HEADER]: '0' } });
    expect(expired.status).toBe(504);
    expect((await expired.json()).title).toBe('DEADLINE_EXCEEDED');
    expect(seen.hits).toBe(0);
    mode = 'slow';
    await fetch(`${base}/thing`, { headers: { [TIMEOUT_HEADER]: '50' } }).catch(() => {});
    await sleep(80);
    expect(seen.aborted).toBe(1);                                    // 300 ms of work stopped at 50 ms
  });

  it('a header asks, it does not order: capped at maxMs', () => {
    const app = express();
    app.use((req, res, next) => { req.context = {}; next(); });
    app.use(deadline({ maxMs: 1_000, now: () => 0 }));
    app.get('/', (req, res) => res.json({ deadline: req.context.deadline }));
    return request(app).get('/').set(TIMEOUT_HEADER, '999999').expect(200, { deadline: 1_000 });
  });
});

describe('25.6 retry budget inside the client', () => {
  it('upstream fully down: per-call retries would triple the load; the budget keeps it near 1.1×', async () => {
    mode = 'down';
    const noBudget = client({ retryBudget: false, breaker: { enabled: false } });
    for (let i = 0; i < 50; i += 1) await noBudget.request({ path: '/thing' }).catch(() => {});
    const unbounded = seen.hits;
    seen.hits = 0;
    const withBudget = client({ retryBudget: { ratio: 0.1, minPerSecond: 0 }, breaker: { enabled: false } });
    for (let i = 0; i < 50; i += 1) await withBudget.request({ path: '/thing' }).catch(() => {});
    expect(unbounded).toBe(150);
    expect(seen.hits).toBe(55);
    expect(withBudget.stats.retries).toBe(5);                        // 10 % of 50 calls
    await noBudget.close();
    await withBudget.close();
  });
});

describe('25.3 load shedding', () => {
  it('sheds above maxInFlight with 503 + Retry-After; health checks are never shed', async () => {
    const shed = loadShedder({ maxInFlight: 2, retryAfterS: 3 });
    const app = express();
    app.use(shed);
    app.get('/health/live', (req, res) => res.json({ ok: true }));
    app.get('/work', async (req, res) => { await sleep(100); res.json({ ok: true }); });
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const results = await Promise.all(Array.from({ length: 6 }, () => fetch(`${url}/work`)));
    const codes = results.map((r) => r.status).sort();
    expect(codes).toEqual([200, 200, 503, 503, 503, 503]);
    expect(results.find((r) => r.status === 503).headers.get('retry-after')).toBe('3');
    expect((await fetch(`${url}/health/live`)).status).toBe(200);
    expect((await fetch(`${url}/work`)).status).toBe(200);          // slots were released
    expect(shed.stats()).toMatchObject({ shedConcurrency: 4, maxInFlightSeen: 2 });
    shed.close();
    server.close();
  });

  it('keyOf: one limit per key (the gateway limits each upstream separately)', async () => {
    const shed = loadShedder({ maxInFlight: 1, keyOf: (req) => req.query.up });
    const app = express();
    app.use(shed);
    app.get('/', async (req, res) => { await sleep(50); res.end(); });
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const codes = (await Promise.all(['a', 'a', 'b'].map((up) => fetch(`${url}/?up=${up}`)))).map((r) => r.status);
    expect(codes.filter((c) => c === 200)).toHaveLength(2);         // one 'a' and the 'b'
    shed.close();
    server.close();
  });
});

// Part 38.5 — a breaker whose window is shorter than the call timeout cannot see timeouts
import { createCircuit as createCircuit38, assertWindowCoversCall } from '../src/index.js';
describe('circuit window vs call timeout (Part 38.5)', () => {
  const slowFailures = async (circuit, n, callMs) => {
    // n calls in parallel (a consumer with prefetch n), each failing only when its timeout expires
    await Promise.all(Array.from({ length: n }, () => circuit.run(() => new Promise((_, reject) => { setTimeout(() => reject(new Error('timeout')), callMs); })).catch(() => {})));
  };
  it('window = call timeout: the failures land after their fires left the window — the circuit stays closed', async () => {
    const c = createCircuit38({ name: 't1', rollingCountTimeout: 300, rollingCountBuckets: 10 });
    await slowFailures(c, 10, 330);
    expect(c.state).toBe('closed');
    c.shutdown();
  });
  it('window = 3 × call timeout: the same failures open it', async () => {
    const c = createCircuit38({ name: 't2', callTimeoutMs: 100, rollingCountTimeout: 300, rollingCountBuckets: 10 });
    await slowFailures(c, 10, 100);
    expect(c.state).toBe('open');
    c.shutdown();
  });
  it('the guard refuses a window shorter than 3 call timeouts', () => {
    expect(() => assertWindowCoversCall({ name: 'psp', rollingCountTimeout: 10_000, callTimeoutMs: 10_000 })).toThrow(/would never open it/);
    expect(() => createCircuit38({ name: 'psp', callTimeoutMs: 10_000 })).toThrow(/would never open it/);
  });
});
