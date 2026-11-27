#!/usr/bin/env node
/**
 * Part 7 lab — a SYNCHRONOUS checkout chain under failure.
 *
 *   client → order → product   (GET price)
 *                  → inventory (POST reservation)
 *                  → payment   (POST charge)        ← we break this one
 *                  → inventory (commit, or release as compensation)
 *
 * Four scenarios, 200 checkouts each, 20 concurrent. Same code, different payment behaviour.
 *   node labs/part-07/sync-chain-lab.js
 */
import express from 'express';
import { setTimeout as sleep } from 'node:timers/promises';

const ORDERS = 200;
const CONCURRENCY = 20;

const SCENARIOS = [
  { name: 'A baseline',                         paymentLatencyMs: 30,    lostResponseRate: 0,   paymentTimeoutMs: 1000, retry: 'none' },
  { name: 'B slow payment (1.2s > 1s timeout)', paymentLatencyMs: 1200,  lostResponseRate: 0,   paymentTimeoutMs: 1000, retry: 'none' },
  { name: 'C lost responses + naive retry',     paymentLatencyMs: 30,    lostResponseRate: 0.3, paymentTimeoutMs: 1000, retry: 'naive' },
  { name: 'D lost responses + idempotent retry', paymentLatencyMs: 30,   lostResponseRate: 0.3, paymentTimeoutMs: 1000, retry: 'idempotent' },
];

/** Deterministic PRNG so every run prints the same numbers. */
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
const urlOf = (server) => `http://localhost:${server.address().port}`;

async function runScenario(scenario) {
  const random = mulberry32(42);

  // ---- product-service: always fast ----
  const product = express();
  product.get('/prices/:sku', (req, res) => res.json({ sku: req.params.sku, priceMinor: 1999 }));

  // ---- inventory-service: reservations with status ----
  const reservations = new Map();
  const inventory = express().use(express.json());
  inventory.post('/reservations', (req, res) => {
    const id = `res_${req.body.orderId}`;
    if (!reservations.has(id)) reservations.set(id, 'RESERVED');
    res.status(201).json({ id });
  });
  inventory.post('/reservations/:id/commit', (req, res) => { reservations.set(req.params.id, 'COMMITTED'); res.json({}); });
  inventory.delete('/reservations/:id', (req, res) => { reservations.set(req.params.id, 'RELEASED'); res.status(204).end(); });

  // ---- payment-service: the troublemaker ----
  const charges = [];
  const chargesByKey = new Map();
  const payment = express().use(express.json());
  payment.post('/charges', async (req, res) => {
    await sleep(scenario.paymentLatencyMs);
    const key = req.get('idempotency-key');
    let charge = key && chargesByKey.get(key);
    if (!charge) {
      charge = { id: `ch_${charges.length + 1}`, orderId: req.body.orderId };
      charges.push(charge);                       // money moved
      if (key) chargesByKey.set(key, charge);
    }
    if (random() < scenario.lostResponseRate) return req.socket.destroy(); // response lost
    res.status(201).json(charge);
  });

  const [productSrv, inventorySrv, paymentSrv] = await Promise.all([listen(product), listen(inventory), listen(payment)]);
  const PRODUCT = urlOf(productSrv);
  const INVENTORY = urlOf(inventorySrv);
  const PAYMENT = urlOf(paymentSrv);

  async function call(url, { method = 'GET', body, headers = {}, timeoutMs = 300 } = {}) {
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  async function charge(orderId) {
    const attempts = scenario.retry === 'none' ? 1 : 3;
    const headers = scenario.retry === 'idempotent' ? { 'idempotency-key': `pay-${orderId}` } : {};
    for (let n = 1; ; n++) {
      try {
        return await call(`${PAYMENT}/charges`, { method: 'POST', body: { orderId, amount: 1999 }, headers, timeoutMs: scenario.paymentTimeoutMs });
      } catch (err) {
        if (n >= attempts) throw err;
      }
    }
  }

  // ---- order-service: the synchronous orchestration ----
  const outcomes = new Map();
  const order = express().use(express.json());
  order.post('/checkout', async (req, res) => {
    const { orderId } = req.body;
    let reservation;
    try {
      await call(`${PRODUCT}/prices/TSHIRT-RED-M`);
      reservation = await call(`${INVENTORY}/reservations`, { method: 'POST', body: { orderId, quantity: 1 } });
      await charge(orderId);
      await call(`${INVENTORY}/reservations/${reservation.id}/commit`, { method: 'POST' });
      outcomes.set(orderId, 'CONFIRMED');
      res.json({ status: 'CONFIRMED' });
    } catch (err) {
      // Compensation: best effort. But did the payment happen? We DON'T KNOW (Part 1.1).
      if (reservation) await call(`${INVENTORY}/reservations/${reservation.id}`, { method: 'DELETE' }).catch(() => {});
      outcomes.set(orderId, 'FAILED');
      res.status(502).json({ status: 'FAILED', reason: err.message });
    }
  });
  const orderSrv = await listen(order);

  // ---- load: ORDERS checkouts, CONCURRENCY at a time ----
  const latencies = [];
  let next = 0;
  const wallStart = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < ORDERS) {
      const orderId = `ord_${++next}`;
      const t = performance.now();
      await fetch(`${urlOf(orderSrv)}/checkout`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderId }),
      }).then((r) => r.text());
      latencies.push(performance.now() - t);
    }
  }));
  const wallSeconds = (performance.now() - wallStart) / 1000;
  await sleep(scenario.paymentLatencyMs + 300); // let slow, already-abandoned payments finish

  // ---- verdict ----
  latencies.sort((a, b) => a - b);
  const pct = (p) => Math.round(latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))]);
  const chargesPerOrder = new Map();
  for (const c of charges) chargesPerOrder.set(c.orderId, (chargesPerOrder.get(c.orderId) ?? 0) + 1);
  const confirmed = [...outcomes.values()].filter((s) => s === 'CONFIRMED').length;

  const result = {
    scenario: scenario.name,
    confirmed,
    failed: ORDERS - confirmed,
    'p50 ms': pct(0.5),
    'p95 ms': pct(0.95),
    'orders/s': Math.round(ORDERS / wallSeconds),
    'charged, order FAILED': [...chargesPerOrder.keys()].filter((id) => outcomes.get(id) !== 'CONFIRMED').length,
    'double-charged': [...chargesPerOrder.values()].filter((n) => n > 1).length,
    'leaked reservations': [...reservations.values()].filter((s) => s === 'RESERVED').length,
  };

  for (const s of [productSrv, inventorySrv, paymentSrv, orderSrv]) { s.closeAllConnections(); s.close(); }
  return result;
}

const rows = [];
for (const scenario of SCENARIOS) rows.push(await runScenario(scenario));
console.table(rows);
