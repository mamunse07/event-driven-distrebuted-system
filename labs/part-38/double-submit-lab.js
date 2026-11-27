#!/usr/bin/env node
/**
 * Part 38.6 lab — "the customer was charged twice". Where can a duplicate payment come from, on the real stack?
 *
 *   A. a retry storm of ONE checkout: 10 identical requests in parallel, same Idempotency-Key (a client that
 *      retries on timeout, a proxy that replays) → must become ONE order and ONE charge
 *   B. the same cart, submitted twice with TWO keys 400 ms apart (a double-click on a client that makes a new key
 *      per click, or an app that generates the key per HTTP attempt) → the server sees two different intents
 *   C. a ProcessPayment delivered twice for one order (RabbitMQ redelivery after a crash is in 38.8): the
 *      payments.order_id UNIQUE constraint and the PSP idempotency key (= orderId) — counted from the database
 *
 *   node labs/part-38/double-submit-lab.js [--json out.json]
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { startStack } from '../support/shopflow-stack.js';

const { values: opts } = parseArgs({ options: { json: { type: 'string' } } });
const stack = await startStack({ run: `lab38_dup_${process.pid}` });
const q = async (db, sql, params) => {
  const c = new pg.Client({ connectionString: stack.dbUrl(db) });
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
};

// A: one key, ten requests at once
const keyA = randomUUID();
const a = await Promise.all(Array.from({ length: 10 }, () => stack.checkoutWith({ key: keyA, customer: 1 })));
const aStatuses = a.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
const aOrderIds = [...new Set(a.map((r) => r.body?.orderId ?? r.body?.data?.orderId ?? r.body?.id).filter(Boolean))];

// B: same cart, two keys, 400 ms apart
const b1 = await stack.checkoutWith({ key: randomUUID(), customer: 2 });
await sleep(400);
const b2 = await stack.checkoutWith({ key: randomUUID(), customer: 2 });

await sleep(8_000);                                                     // both sagas finish
const orders = await q('order', `SELECT customer_id, count(*)::int AS orders, array_agg(status) AS statuses FROM orders GROUP BY customer_id ORDER BY customer_id`);
const payments = await q('payment', `SELECT count(*)::int AS payments, count(DISTINCT order_id)::int AS orders FROM payments WHERE status = 'SUCCEEDED'`);
// C: what the database allows — a second payment row for one order is refused by the UNIQUE constraint
const [anyPayment] = await q('payment', `SELECT order_id FROM payments LIMIT 1`);
let unique = null;
try {
  await q('payment', `INSERT INTO payments (id, order_id, amount, currency, status, created_at, updated_at) VALUES ($1, $2, 1999, 'EUR', 'INITIATED', now(), now())`, [`pay_${randomUUID()}`, anyPayment.order_id]);
  unique = 'second row ACCEPTED';
} catch (err) { unique = `refused: ${err.message}`; }
// the detective control: same customer, same total, two orders within 60 s (docs/ops/runbooks.md#duplicate-charge)
const suspects = await q('order', `
  SELECT a.customer_id, a.id AS first, b.id AS second, round(extract(epoch FROM b.created_at - a.created_at)::numeric, 2) AS seconds_apart
    FROM orders a JOIN orders b ON b.customer_id = a.customer_id AND b.total_minor = a.total_minor
     AND b.created_at > a.created_at AND b.created_at < a.created_at + interval '60 seconds'
   WHERE a.status = 'CONFIRMED' AND b.status = 'CONFIRMED'`);

const result = {
  A: { requests: 10, statuses: aStatuses, distinctOrderIdsInResponses: aOrderIds.length },
  B: { statuses: [b1.status, b2.status] },
  ordersByCustomer: orders,
  payments: payments[0],
  uniqueConstraint: unique,
  suspectedDoubleSubmits: suspects.map((s) => ({ customer: s.customer_id, secondsApart: Number(s.seconds_apart) })),
};
console.log(JSON.stringify(result, null, 2));
if (opts.json) writeFileSync(opts.json, JSON.stringify(result, null, 2));
await stack.stop();
process.exit(0);
