#!/usr/bin/env node
/**
 * Part 38 lab — production failures injected into the REAL checkout path, one scenario per run.
 *
 * The processes of labs/support/shopflow-stack.js (gateway, order API + worker, inventory worker, payment worker,
 * PostgreSQL, RabbitMQ, Kafka, Prometheus) under steady traffic. Every run has the same shape:
 *
 *   baseline ── inject ── (fault) ── recover ── (after) ── traffic stops ── drain ── invariants
 *
 * Recorded: every checkout's HTTP status and latency per phase; once a second, each alert expression of
 * infrastructure/observability/alerts.yml evaluated as PromQL (the condition, WITHOUT its `for:` — "when could
 * we have known"); scenario-specific signals. After the drain, the invariants every failure must leave intact:
 *
 *   I1 every order is terminal (CONFIRMED / CANCELLED)       I4 no reservation is left for a terminal order
 *   I2 CONFIRMED ⇒ payment SUCCEEDED, exactly one SALE line   I5 on_hand = initial − SALE movements
 *   I3 CANCELLED ⇒ no payment left SUCCEEDED (refunded/failed) I6 no outbox row left pending
 *
 *   node labs/part-38/failure-lab.js <scenario> [--json out.json] [--logs all.log] [--rate 4] [--latency 6000]
 *   scenarios: rabbitmq database redis psp-slow consumer-crash cascade spike db-latency replay · poison-reply (Part 39.2)
 * Needs: PostgreSQL 16 (pg_ctlcluster), RabbitMQ (rabbitmqctl), Redis (redis-server), Kafka (kfake),
 * prometheus on PATH (or PROMETHEUS_BIN). Lab only: it stops shared services.
 */
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import net from 'node:net';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import YAML from 'yaml';
import pg from 'pg';
import { startStack } from '../support/shopflow-stack.js';
import { createKafka, resetGroupOffsets, createEventProducer, createEvent } from '@shopflow/messaging';
import { skipRecord } from '../../tools/kafka-skip.js';

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: { json: { type: 'string' }, logs: { type: 'string' }, rate: { type: 'string', default: '4' }, latency: { type: 'string', default: '6000' }, drain: { type: 'string', default: '240' } },
});
const name = positionals[0];
const RATE = Number(opts.rate);
const sh = (cmd) => { try { return execSync(cmd, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).toString().trim(); } catch (err) { return `ERR ${err.stderr?.toString().trim() ?? err.message}`; } };
const ALERTS = YAML.parse(readFileSync(new URL('../../infrastructure/observability/alerts.yml', import.meta.url), 'utf8'))
  .groups.flatMap((g) => g.rules).filter((r) => r.alert);
const INITIAL_STOCK = 1_000_000;

// ------------------------------------------------------------------------------------------- scenarios
// at: seconds after traffic starts. `env` is applied when the stack starts; `startAt` (epoch ms of traffic t=0)
// lets a scenario express a fault window in wall-clock time (the fake PSP's latency window).
const SCENARIOS = {
  rabbitmq: {
    what: 'RabbitMQ stops (all queues, all connections) for 30 s',
    traffic: 70,
    steps: [
      { at: 20, do: () => sh('rabbitmqctl stop_app'), label: 'rabbitmqctl stop_app' },
      { at: 50, do: () => sh('rabbitmqctl start_app'), label: 'rabbitmqctl start_app' },
    ],
    signals: { outboxOldestS: 'max(outbox_oldest_pending_age_seconds)', readyMessages: 'sum(rabbitmq_detailed_queue_messages_ready)' },
  },
  database: {
    what: 'PostgreSQL crashes (immediate shutdown) and is back after 20 s — every service database at once',
    traffic: 60,
    steps: [
      { at: 20, do: () => sh('pg_ctlcluster 16 main stop -m immediate'), label: 'pg_ctlcluster stop -m immediate' },
      { at: 40, do: () => sh('pg_ctlcluster 16 main start'), label: 'pg_ctlcluster start' },
    ],
    signals: { poolWaiting: 'max(db_client_connections{state="waiting"})', targetsDown: 'count(up{job="shopflow"} == 0) or vector(0)' },
  },
  redis: {
    what: 'Redis (the gateway\'s rate-limit store) is gone for 30 s',
    traffic: 70,
    env: () => ({ 'api-gateway': { RATE_LIMIT_REDIS_URL: 'redis://127.0.0.1:6379' } }),
    steps: [
      { at: 20, do: () => sh('redis-cli -p 6379 shutdown nosave'), label: 'redis-cli shutdown nosave' },
      { at: 50, do: () => sh('cd /tmp && redis-server --port 6379 --daemonize yes --protected-mode no'), label: 'redis-server started' },
    ],
    signals: {},
  },
  'psp-slow': {
    what: 'PayFast answers slowly for 30 s (PSP_FAKE_LATENCY_MS)',
    traffic: 70,
    env: (startAt) => ({ 'payment-service-worker': { PSP_FAKE_LATENCY_MS: opts.latency, PSP_FAKE_LATENCY_WINDOW: `${startAt + 20_000}-${startAt + 50_000}` } }),
    steps: [{ at: 20, label: `PayFast latency ${opts.latency} ms begins` }, { at: 50, label: 'PayFast latency ends' }],
    signals: {
      paymentQueueReady: 'sum(rabbitmq_detailed_queue_messages_ready{queue=~"payment-service.*"})',
      paymentUnacked: 'sum(rabbitmq_detailed_queue_messages_unacked{queue=~"payment-service.*"})',
      pspP99: 'histogram_quantile(0.99, sum by (le) (rate(psp_request_duration_seconds_bucket{operation="charge"}[10s])))',
      circuitOpen: 'max(psp_circuit_open) or vector(-1)',
    },
  },
  'consumer-crash': {
    what: 'the payment worker is SIGKILLed three times (a crash loop), restarted after 3 s each time',
    traffic: 60,
    steps: [20, 30, 40].flatMap((at) => [
      { at, do: (s) => s.kill('payment-service-worker'), label: 'payment worker SIGKILL' },
      { at: at + 3, do: (s) => s.restart('payment-service-worker'), label: 'payment worker restarted' },
    ]),
    signals: { paymentUnacked: 'sum(rabbitmq_detailed_queue_messages_unacked{queue=~"payment-service.*"})' },
  },
  cascade: {
    what: 'the inventory worker freezes (SIGSTOP) for 150 s, longer than the saga\'s reservation timeout (30 s × 3 resends)',
    traffic: 60,
    steps: [
      { at: 15, do: (s) => s.signal('inventory-service-worker', 'SIGSTOP'), label: 'inventory worker SIGSTOP' },
      { at: 165, do: (s) => s.signal('inventory-service-worker', 'SIGCONT'), label: 'inventory worker SIGCONT' },
    ],
    signals: {
      inventoryQueueReady: 'sum(rabbitmq_detailed_queue_messages_ready{queue=~"inventory-service.*"})',
      sagasOverdue: 'sum(checkout_sagas_overdue)',
    },
  },
  spike: {
    what: `traffic ×20 (${RATE} → ${RATE * 20} checkouts/s) for 30 s`,
    traffic: 80,
    rate: (t) => (t >= 20 && t < 50 ? RATE * 20 : RATE),
    steps: [{ at: 20, label: `rate ×20 → ${RATE * 20}/s` }, { at: 50, label: `rate back to ${RATE}/s` }],
    signals: {
      eventLoopP99Ms: 'max(nodejs_eventloop_lag_p99_seconds) * 1000',
      poolWaiting: 'max(db_client_connections{state="waiting"})',
      readyMessages: 'sum(rabbitmq_detailed_queue_messages_ready)',
    },
  },
  'db-latency': {
    what: '+20 ms round trip on every PostgreSQL connection (a TCP proxy that holds each chunk 10 ms each way — a cross-AZ hop or a noisy network)',
    traffic: 70,
    // the services reach PostgreSQL through the lab's proxy on 127.0.0.1:6543 (tc netem needs a kernel module the lab machine lacks)
    env: () => Object.fromEntries(['order-service', 'order-service-worker', 'inventory-service-worker', 'payment-service-worker']
      .map((p) => [p, { DATABASE_URL: viaProxy(p.startsWith('order') ? 'order' : p.split('-')[0]) }])),
    steps: [
      { at: 20, do: () => { latencyProxy.delayMs = 10; return 'proxy delay 10 ms each way'; }, label: '+20 ms RTT to PostgreSQL' },
      { at: 50, do: () => { latencyProxy.delayMs = 0; return 'proxy delay 0'; }, label: 'latency removed' },
    ],
    signals: { poolWaiting: 'max(db_client_connections{state="waiting"})', outboxOldestS: 'max(outbox_oldest_pending_age_seconds)' },
  },
  replay: {
    what: 'the saga\'s consumer group is reset to the EARLIEST offset — every reply the saga ever saw arrives again',
    traffic: 40,
    steps: [
      { at: 45, do: (s) => s.kill('order-service-worker', 'SIGTERM'), label: 'order worker stopped (offsets can only move for a stopped group)' },
      { at: 50, do: () => replayFromEarliest(), label: 'kafka-replay order-service.checkout-saga --to earliest' },
      { at: 52, do: (s) => s.restart('order-service-worker'), label: 'order worker restarted' },
    ],
    snapshotAt: 44,
    signals: { sagaLastRecordAgeS: 'max(kafka_consumer_last_record_age_seconds{group="order-service.checkout-saga"})' },
  },
  // Part 39.2 — an incident, not a Part 38 chapter: ONE malformed PaymentSucceeded (no paymentId — a producer bug on a
  // rare path) lands on one partition of payments.payment-events.v1. The saga's reply consumer is BLOCKING (ADR-014):
  // since Part 38.18 the record is poison by contract, so that partition stops; every other partition carries on.
  // At 75 s the on-call does what docs/ops/runbooks.md#poison-messages says: stop the worker, skip exactly that record
  // (tools/kafka-skip.js), start the worker.
  'poison-reply': {
    what: 'one malformed PaymentSucceeded blocks one partition of the saga\'s reply topic; skipped at 75 s',
    traffic: 60,
    steps: [
      { at: 15, do: () => publishPoison(), label: 'a malformed PaymentSucceeded is published (key ord_poison)' },
      { at: 75, do: (s) => s.kill('order-service-worker', 'SIGTERM'), label: 'on-call: order worker stopped' },
      { at: 80, do: () => skipPoison(), label: 'on-call: kafka-skip the poison record' },
      { at: 82, do: (s) => s.restart('order-service-worker'), label: 'on-call: order worker started' },
    ],
    signals: {
      sagasOldestS: 'max(checkout_sagas_oldest_age_seconds)',
      sagaPartitionAgeS: 'max(kafka_consumer_last_record_age_seconds{group="order-service.checkout-saga", topic="payments.payment-events.v1"})',
      poisoned: 'sum(increase(messaging_process_messages_total{outcome="poison"}[1m])) or vector(0)',
    },
  },
};

// Part 39.2: the poison record's coordinates come from the worker's own log line, as an on-call engineer reads them
let poisonAt = null;
const watchLog = (proc, line) => {
  if (proc === 'order-service-worker' && line.includes('partition BLOCKED') && !poisonAt) {
    try { const j = JSON.parse(line); poisonAt = { topic: j.topic, partition: j.partition, offset: j.offset }; } catch { /* not JSON */ }
  }
};
async function publishPoison() {
  const kafka = createKafka({ brokers: (process.env.KAFKA_BROKERS ?? '127.0.0.1:9092,127.0.0.1:9093,127.0.0.1:9094').split(','), clientId: 'lab39-poison', logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const producer = createEventProducer({ kafka, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  await producer.start();
  const envelope = createEvent({ id: crypto.randomUUID(), type: 'PaymentSucceeded', occurredAt: new Date().toISOString(), producer: 'payment-service',
    correlationId: crypto.randomUUID(), aggregateType: 'Payment', aggregateId: 'pay_poison',
    payload: { orderId: 'ord_poison', amount: 1999, currency: 'EUR', providerRef: 'pf_x' } });    // paymentId missing
  await producer.send([{ topic: 'payments.payment-events.v1', key: 'ord_poison', envelope }]);
  await producer.stop();
  return 'sent';
}
async function skipPoison() {
  if (!poisonAt) return 'no poison record seen in the log';
  const kafka = createKafka({ brokers: (process.env.KAFKA_BROKERS ?? '127.0.0.1:9092,127.0.0.1:9093,127.0.0.1:9094').split(','), clientId: 'lab39-skip', logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const admin = kafka.admin();
  await admin.connect();
  try { return JSON.stringify(await skipRecord(kafka, admin, { groupId: 'order-service.checkout-saga', ...poisonAt })); } catch (err) { return `ERR ${err.message}`; } finally { await admin.disconnect(); }
}

// a TCP proxy in front of PostgreSQL with an adjustable per-chunk delay; order is kept per direction (one chain each)
const latencyProxy = { delayMs: 0 };
function startLatencyProxy(port, target) {
  const pipe = (from, to) => {
    let chain = Promise.resolve();
    from.on('data', (chunk) => {
      const d = latencyProxy.delayMs;
      chain = chain.then(() => (d ? sleep(d) : null)).then(() => { if (!to.destroyed) to.write(chunk); });
    });
    from.on('end', () => chain.then(() => to.end()));
    from.on('error', () => to.destroy());
  };
  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    pipe(client, upstream); pipe(upstream, client);
  });
  return new Promise((r) => { server.listen(port, '127.0.0.1', () => r(server)); });
}
const ADMIN = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
let runName = '';
const viaProxy = (db) => ADMIN.replace(/@[^/]+\//, '@127.0.0.1:6543/').replace(/\/[^/]*$/, `/${runName}_${db}`);

const REPLY_TOPICS = ['inventory.reservation-events.v1', 'payments.payment-events.v1'];
async function replayFromEarliest() {
  const kafka = createKafka({ brokers: (process.env.KAFKA_BROKERS ?? '127.0.0.1:9092,127.0.0.1:9093,127.0.0.1:9094').split(','), clientId: 'lab38-replay', logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const admin = kafka.admin();
  await admin.connect();
  const out = [];
  for (const topic of REPLY_TOPICS) {
    try { out.push(`${topic}: ${JSON.stringify(await resetGroupOffsets(kafka, admin, { groupId: 'order-service.checkout-saga', topic, to: 'earliest' }))}`); } catch (err) { out.push(`${topic}: ${err.message}`); }
  }
  await admin.disconnect();
  return out.join('; ');
}

// ------------------------------------------------------------------------------------------- the run
const sc = SCENARIOS[name];
if (!sc) { console.error(`usage: failure-lab.js <${Object.keys(SCENARIOS).join('|')}>`); process.exit(1); }

const run = `lab38_${name.replace(/-/g, '_')}_${process.pid}`;
runName = run;
const proxyServer = name === 'db-latency' ? await startLatencyProxy(6543, { host: '127.0.0.1', port: 5432 }) : null;
const startAt = Date.now() + 25_000;                       // traffic t=0 in wall-clock time (stack start < 25 s)
const onLog = (proc, line) => { watchLog(proc, line); if (opts.logs) appendFileSync(opts.logs, `${proc} ${line}\n`); };
const stack = await startStack({ run, env: sc.env?.(startAt) ?? {}, onLog });
if (Date.now() > startAt) console.warn('stack took longer than 25 s: wall-clock windows are shifted');
await sleep(Math.max(0, startAt - Date.now()));
const t0 = performance.now();
const now = () => (performance.now() - t0) / 1000;

const injectAt = sc.steps[0].at;
const recoverAt = sc.steps.at(-1).at;
const phaseOf = (t) => (t < injectAt ? 'baseline' : t < recoverAt ? 'fault' : 'after');
const requests = [];
const timeline = [];
const samples = [];
const firstTrue = {};

// one connection per query: a database outage must not take the lab's own client with it
async function q(db, sql) {
  const c = new pg.Client({ connectionString: stack.dbUrl(db), connectionTimeoutMillis: 2_000 });
  try { await c.connect(); return (await c.query(sql)).rows; } finally { await c.end().catch(() => {}); }
}

const traffic = (async () => {
  const inflight = [];
  let next = 0;
  while (now() < sc.traffic) {
    const r = sc.rate?.(now()) ?? RATE;
    const t = now();
    const started = performance.now();
    inflight.push(stack.checkout().then((status) => requests.push({ t, phase: phaseOf(t), status, ms: performance.now() - started })));
    next += 1000 / r;
    await sleep(Math.max(0, next - (performance.now() - t0)));
  }
  await Promise.all(inflight);
})();

const steps = (async () => {
  for (const step of sc.steps) {
    await sleep(Math.max(0, step.at * 1000 - (performance.now() - t0)));
    const out = step.do ? await step.do(stack) : '';
    timeline.push({ t: Number(now().toFixed(1)), what: step.label, out: typeof out === 'string' ? out.slice(0, 300) : undefined });
    console.log(`t=${now().toFixed(1)} s  ${step.label}${out ? `  → ${String(out).slice(0, 160)}` : ''}`);
  }
})();

let snapshot = null;
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    const t = Number(now().toFixed(0));
    const row = { t };
    await Promise.all([
      ...ALERTS.map(async (a) => {
        const res = await stack.promql(a.expr).catch(() => []);
        if (res.length && firstTrue[a.alert] === undefined) {
          firstTrue[a.alert] = t;
          timeline.push({ t, what: `alert condition true: ${a.alert} (for: ${a.for ?? '0s'})` });
          console.log(`t=${t} s  alert condition true: ${a.alert}`);
        }
      }),
      ...Object.entries(sc.signals).map(async ([k, expr]) => {
        const res = await stack.promql(expr).catch(() => []);
        row[k] = res.length ? Number(Number(res[0].value[1]).toFixed(3)) : null;
      }),
      q('order', `SELECT status, count(*)::int AS n FROM orders GROUP BY status`)
        .then((rows) => { row.orders = Object.fromEntries(rows.map((x) => [x.status, x.n])); }, () => { row.orders = 'unreachable'; }),
    ]);
    samples.push(row);
    if (sc.snapshotAt && !snapshot && t >= sc.snapshotAt) snapshot = await countEffects().catch(() => null);
    await sleep(1_000);
  }
})();

// effects that a replay must not multiply (Part 38.7)
async function countEffects() {
  const [o] = await q('order', `SELECT (SELECT count(*) FROM outbox)::int AS outbox, (SELECT count(*) FROM order_timeline)::int AS timeline,
    (SELECT count(*) FROM orders WHERE status = 'CONFIRMED')::int AS confirmed, (SELECT count(*) FROM orders WHERE status = 'CANCELLED')::int AS cancelled`);
  const [p] = await q('payment', `SELECT count(*)::int AS payments, (SELECT count(*) FROM outbox)::int AS outbox FROM payments`);
  const [i] = await q('inventory', `SELECT (SELECT count(*) FROM stock_movements WHERE reason = 'SALE')::int AS sales, (SELECT count(*) FROM outbox)::int AS outbox`);
  return { order: o, payment: p, inventory: i };
}

await traffic;
await steps;
const trafficEnd = now();
// drain: until every order is terminal, or the cap
const drainCap = Number(opts.drain);
let drained = null;
for (let i = 0; i < drainCap; i += 1) {
  const rows = await q('order', `SELECT count(*)::int AS n FROM orders WHERE status NOT IN ('CONFIRMED', 'CANCELLED')`).catch(() => [{ n: -1 }]);
  if (rows[0].n === 0) { drained = Number((now() - trafficEnd).toFixed(1)); break; }
  await sleep(1_000);
}
await sleep(3_000);
sampling = false;
await sampler;

// ------------------------------------------------------------------------------------------- invariants
const orders = await q('order', `SELECT id, status, cancellation_reason FROM orders`);
const payments = new Map((await q('payment', `SELECT order_id, status FROM payments`)).map((r) => [r.order_id, r.status]));
const sales = new Map((await q('inventory', `SELECT order_id, count(*)::int AS n FROM stock_movements WHERE reason = 'SALE' GROUP BY order_id`)).map((r) => [r.order_id, r.n]));
const reservations = new Set((await q('inventory', `SELECT DISTINCT order_id FROM reservations`)).map((r) => r.order_id));
const [{ on_hand: onHand }] = await q('inventory', `SELECT on_hand FROM stock_items WHERE sku = 'MUG-BLUE'`);
const pending = {
  order: (await q('order', `SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`))[0].n,
  payment: (await q('payment', `SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`))[0].n,
  inventory: (await q('inventory', `SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`))[0].n,
};
const terminal = (o) => o.status === 'CONFIRMED' || o.status === 'CANCELLED';
const saleTotal = [...sales.values()].reduce((a, b) => a + b, 0);
const inv = {
  I1_allTerminal: orders.filter((o) => !terminal(o)).length,
  I2_confirmedWithoutPaymentOrSale: orders.filter((o) => o.status === 'CONFIRMED' && (payments.get(o.id) !== 'SUCCEEDED' || sales.get(o.id) !== 1)).length,
  I3_cancelledStillCharged: orders.filter((o) => o.status === 'CANCELLED' && payments.get(o.id) === 'SUCCEEDED').length,
  I4_reservationsLeft: orders.filter((o) => terminal(o) && reservations.has(o.id)).length,
  I5_stockMismatch: INITIAL_STOCK - saleTotal - onHand,
  I6_outboxPending: pending.order + pending.payment + pending.inventory,
};
const byStatus = orders.reduce((acc, o) => ({ ...acc, [o.status]: (acc[o.status] ?? 0) + 1 }), {});
const reasons = orders.filter((o) => o.cancellation_reason).reduce((acc, o) => ({ ...acc, [o.cancellation_reason]: (acc[o.cancellation_reason] ?? 0) + 1 }), {});

const phases = {};
for (const ph of ['baseline', 'fault', 'after']) {
  const rs = requests.filter((r) => r.phase === ph);
  const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
  const pct = (p) => Math.round(ms[Math.floor(p * (ms.length - 1))] ?? 0);
  phases[ph] = { requests: rs.length, status: rs.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {}), p50Ms: pct(0.5), p99Ms: pct(0.99) };
}
const effects = sc.snapshotAt ? { before: snapshot, after: await countEffects() } : undefined;

console.log(`\n${name}: ${sc.what}`);
for (const [ph, v] of Object.entries(phases)) console.log(`  ${ph.padEnd(8)} ${String(v.requests).padStart(4)} checkouts  ${JSON.stringify(v.status)}  p50 ${v.p50Ms} ms  p99 ${v.p99Ms} ms`);
console.log(`  orders: ${JSON.stringify(byStatus)}  cancellation reasons: ${JSON.stringify(reasons)}`);
console.log(`  drained ${drained === null ? `NOT within ${drainCap} s` : `${drained} s after traffic stopped`}`);
console.log(`  invariants: ${Object.entries(inv).map(([k, v]) => `${k}=${v}`).join('  ')}  → ${Object.values(inv).every((v) => v === 0) ? 'ALL HOLD' : 'VIOLATED'}`);
if (effects) console.log(`  effects before replay ${JSON.stringify(effects.before)}\n  effects after replay  ${JSON.stringify(effects.after)}`);

if (opts.json) {
  writeFileSync(opts.json, JSON.stringify({ scenario: name, what: sc.what, rate: RATE, phases, orders: byStatus, reasons, drainedS: drained, invariants: inv, firstAlertConditionS: firstTrue, timeline: timeline.sort((a, b) => a.t - b.t), samples, effects }, null, 2));
}
await stack.stop();
proxyServer?.close();
process.exit(0);
