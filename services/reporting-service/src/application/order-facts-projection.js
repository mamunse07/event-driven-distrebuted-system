import { PoisonMessageError } from '@shopflow/messaging';
import { createUpcaster } from '@shopflow/contracts';

/**
 * Part 14.3 — consumer-first migration of OrderConfirmed v1 → v2 (Money as one value object).
 * The projection is written against v2 only; v1 events (everything order-service publishes today,
 * and everything in the topic's 30-day history) are lifted to v2 before they reach the switch.
 */
const upcast = createUpcaster({
  OrderConfirmed: { 1: ({ totalAmount, currency, ...rest }) => ({ ...rest, total: { amountMinor: totalAmount, currency } }) },
});

/**
 * Projection: ordering.order-events.v1 → order_facts.
 *
 * Idempotent without an inbox: every statement is an UPSERT that sets the columns this event
 * owns, with COALESCE so a column, once known, is never overwritten by NULL. Apply the same
 * event 1× or 10× → same row. Apply the whole topic again (replay) → same table.
 *
 * Order between events of ONE order is guaranteed (key = orderId → one partition), but the
 * projection does not even rely on it: OrderConfirmed before OrderCreated still converges.
 *
 * What would NOT be idempotent: `UPDATE daily_totals SET revenue = revenue + $1` — every
 * redelivery would count the money again. Store facts, compute aggregates (the daily_sales view).
 */
export function makeOrderFactsProjection({ pool }) {
  const upsert = (columns, values, meta) => {
    const names = ['order_id', ...columns, 'last_event_id', 'last_partition', 'last_offset'];
    const params = [...values, meta.eventId, meta.partition, meta.offset];
    const placeholders = params.map((_, i) => `$${i + 1}`);
    const updates = columns.map((c) => `${c} = COALESCE(EXCLUDED.${c}, order_facts.${c})`);
    return pool.query(
      // security-ok: SQL-DYNAMIC column names are literals of this module (the switch below), never event data; values are $n parameters
      `INSERT INTO order_facts (${names.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (order_id) DO UPDATE SET ${updates.join(', ')},
         last_event_id = EXCLUDED.last_event_id, last_partition = EXCLUDED.last_partition,
         last_offset = EXCLUDED.last_offset, updated_at = now()`,
      params,
    );
  };

  return async function apply(incoming, kafkaMeta) {
    const envelope = upcast(incoming);
    const p = envelope.payload;
    if (!p?.orderId) throw new PoisonMessageError(`${envelope.eventType} without orderId`);
    const meta = { eventId: envelope.eventId, partition: kafkaMeta.partition, offset: kafkaMeta.offset };
    switch (envelope.eventType) {
      case 'OrderCreated':
        return upsert(
          ['customer_id', 'currency', 'total_amount', 'line_count', 'created_at'],
          [p.orderId, p.customerId, p.currency, p.totalAmount, p.lines?.length ?? null, envelope.occurredAt],
          meta,
        );
      case 'OrderConfirmed':
        return upsert(
          ['customer_id', 'currency', 'total_amount', 'confirmed_at', 'payment_id'],
          [p.orderId, p.customerId, p.total.currency, p.total.amountMinor, envelope.occurredAt, p.paymentId],
          meta,
        );
      case 'OrderCancelled':
        return upsert(['customer_id', 'cancelled_at', 'cancel_reason'], [p.orderId, p.customerId, envelope.occurredAt, p.reason], meta);
      default:
        return null; // a new event type on the topic is not an error — tolerant reader (Part 14)
    }
  };
}

/** @returns {Promise<{ day: string, currency: string, orders: number, revenueMinor: number }[]>} */
export async function dailySales(pool, { from, to }) {
  const { rows } = await pool.query(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, currency, orders::int AS orders, revenue_minor::bigint AS revenue_minor
       FROM daily_sales WHERE day BETWEEN $1 AND $2 ORDER BY day, currency`,
    [from, to],
  );
  return rows.map((r) => ({ day: r.day, currency: r.currency, orders: r.orders, revenueMinor: r.revenue_minor }));
}
