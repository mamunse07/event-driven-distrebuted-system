#!/usr/bin/env node
/**
 * Part 37.2 — after ONE service's database was restored to an earlier point, find where it now disagrees with the
 * others, and roll it forward from the event log where that is possible.
 *
 * A restore makes order_db consistent with ITSELF at the recovery point T — and inconsistent with payment_db and
 * inventory_db, which kept running. The other services are evidence of what happened after T:
 *
 *   LOST        a payment or a reservation names an order that order_db no longer has (placed after T)
 *               → OrderCreated in Kafka still has it (topic retention 30 days, @shopflow/messaging TOPICS): customer, lines, total — NOT the
 *                 shipping address (PII stays in order_db, by contract). Rebuildable, address missing.
 *               → not in Kafka either: only the payment's amount is known. A person decides (refund).
 *   BEHIND      order_db says PENDING/AWAITING_PAYMENT, payment_db says SUCCEEDED → the saga moved on after T
 *   REPLAYS     outbox rows unpublished at T: the publisher sends them again → consumers deduplicate (Part 18)
 *   KEYS        idempotency keys of the lost orders are gone: a client retrying one within 24 h creates a NEW order
 *
 *   node tools/dr/reconcile-orders.js --orders <url> --payments <url> --inventory <url> --kafka <brokers> --since <ISO time of T>
 *        [--topic ordering.order-events.v1] [--apply]    --apply: recreate LOST orders from OrderCreated (status from
 *        the payment), with a timeline entry RECOVERED and address {"missing": true}. Never touches the other stores.
 */
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createKafka, resetGroupOffsets, parseKafkaEnvelope } from '@shopflow/messaging';

export const TOPIC = 'ordering.order-events.v1';

/** OrderCreated events with occurredAt ≥ since, by orderId (offsets by timestamp: Part 11.6's replay mechanism) */
export async function readOrderCreatedSince({ kafka, topic = TOPIC, since, timeoutMs = 15_000 }) {
  const admin = kafka.admin();
  await admin.connect();
  const groupId = `dr-reconcile-${randomUUID()}`;
  const found = new Map();
  try {
    const start = await resetGroupOffsets(kafka, admin, { groupId, topic, to: since });
    const end = new Map((await admin.fetchTopicOffsets(topic)).map(({ partition, high }) => [partition, Number(high)]));
    const pending = new Set(start.filter(({ partition, offset }) => Number(offset) >= 0 && Number(offset) < end.get(partition)).map((p) => p.partition));
    if (pending.size === 0) return found;
    const consumer = kafka.consumer({ kafkaJS: { groupId, autoCommit: false, fromBeginning: false } });
    await consumer.connect();
    await consumer.subscribe({ topics: [topic] });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`event log not read to its end within ${timeoutMs} ms`)), timeoutMs);
      consumer.run({
        eachMessage: async ({ partition, message }) => {
          const env = parseKafkaEnvelope(message);
          if (env.eventType === 'OrderCreated' && new Date(env.occurredAt) >= since) found.set(env.payload.orderId, env);
          if (Number(message.offset) + 1 >= end.get(partition)) pending.delete(partition);
          if (pending.size === 0) { clearTimeout(timer); resolve(); }
        },
      }).catch(reject);
    });
    await consumer.disconnect();
  } finally {
    await admin.deleteGroups([groupId]).catch(() => {});
    await admin.disconnect();
  }
  return found;
}

/** @returns the findings; nothing is changed */
export async function reconcile({ orders, payments, inventory, events }) {
  const [{ rows: o }, { rows: p }, { rows: r }, { rows: outbox }, { rows: [{ t }] }] = await Promise.all([
    orders.query('SELECT id, status, total_minor FROM orders'),
    payments.query("SELECT order_id, status, amount, currency FROM payments"),
    inventory.query('SELECT DISTINCT order_id FROM reservations UNION SELECT DISTINCT order_id FROM stock_movements WHERE order_id IS NOT NULL'),
    orders.query("SELECT kind, count(*)::int AS n FROM outbox WHERE published_at IS NULL GROUP BY kind"),
    orders.query('SELECT max(created_at) AS t FROM orders'),
  ]);
  const have = new Map(o.map((x) => [x.id, x]));
  const paymentOf = new Map(p.map((x) => [x.order_id, x]));
  const referenced = new Set([...p.map((x) => x.order_id), ...r.map((x) => x.order_id)]);
  const lost = [...referenced].filter((id) => !have.has(id)).sort().map((id) => ({
    orderId: id,
    payment: paymentOf.get(id)?.status ?? null,
    amount: paymentOf.get(id)?.amount ?? null,
    event: events.has(id),
  }));
  const behind = o.filter((x) => ['PENDING', 'AWAITING_PAYMENT'].includes(x.status) && paymentOf.get(x.id)?.status === 'SUCCEEDED')
    .map((x) => ({ orderId: x.id, order: x.status, payment: 'SUCCEEDED' }));
  const moneyMismatch = o.filter((x) => paymentOf.get(x.id) && Number(paymentOf.get(x.id).amount) !== Number(x.total_minor)).map((x) => x.id);
  return {
    newestOrderAfterRestore: t,
    lost,
    rebuildable: lost.filter((l) => l.event).length,
    unrecoverable: lost.filter((l) => !l.event),
    behind,
    moneyMismatch,
    outboxToResend: Object.fromEntries(outbox.map((x) => [x.kind, x.n])),
  };
}

const STATUS_FROM_PAYMENT = { SUCCEEDED: 'CONFIRMED', FAILED: 'CANCELLED', INITIATED: 'AWAITING_PAYMENT' };

/** Roll order_db forward for the LOST orders that the event log still has. Idempotent (ON CONFLICT DO NOTHING). */
export async function applyRecovery({ orders, findings, events, now = new Date() }) {
  let recovered = 0;
  for (const l of findings.lost.filter((x) => x.event)) {
    const e = events.get(l.orderId).payload;
    const status = STATUS_FROM_PAYMENT[l.payment] ?? 'PENDING';
    const client = await orders.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        `INSERT INTO orders (id, customer_id, currency, status, total_minor, shipping_address, cancellation_reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
        [e.orderId, e.customerId, e.currency, status, e.totalAmount, JSON.stringify({ missing: true, recoveredFrom: 'OrderCreated' }),
          status === 'CANCELLED' ? 'PAYMENT_FAILED' : null, events.get(l.orderId).occurredAt],
      );
      if (ins.rowCount === 1) {
        for (const line of e.lines) {
          await client.query('INSERT INTO order_lines (order_id, sku, product_name, unit_price_minor, quantity) VALUES ($1, $2, $3, $4, $5)',
            [e.orderId, line.sku, line.productName ?? line.sku, line.unitPrice, line.quantity]);
        }
        await client.query("INSERT INTO order_timeline (order_id, status, reason, occurred_at) VALUES ($1, 'RECOVERED', $2, $3)",
          [e.orderId, `restored from OrderCreated after a database restore; status ${status} from payment; shipping address missing`, now]);
        recovered += 1;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }
  return recovered;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────────────
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const need = (n) => opt(n) ?? (console.error(`missing ${n}`), process.exit(64));
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const pools = Object.fromEntries(['orders', 'payments', 'inventory'].map((k) => [k, new pg.Pool({ connectionString: need(`--${k}`), max: 2 })]));
  const kafka = createKafka({ brokers: need('--kafka').split(','), clientId: 'dr-reconcile', logger: quiet });
  const since = new Date(need('--since'));
  const events = await readOrderCreatedSince({ kafka, topic: opt('--topic') ?? TOPIC, since });
  const findings = await reconcile({ ...pools, events });
  console.log(JSON.stringify({ since, eventsRead: events.size, ...findings }, null, 2));
  if (args.includes('--apply')) console.log(`recovered from the event log: ${await applyRecovery({ orders: pools.orders, findings, events })}`);
  await Promise.all(Object.values(pools).map((p) => p.end()));
}
