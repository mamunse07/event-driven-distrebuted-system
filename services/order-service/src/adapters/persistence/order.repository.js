import { Order } from '../../domain/order.js';
import { OrderLine } from '../../domain/order-line.js';
import { ShippingAddress } from '../../domain/shipping-address.js';

function toDomain(row, lineRows) {
  return new Order({
    id: row.id,
    customerId: row.customer_id,
    currency: row.currency,
    status: row.status,
    shippingAddress: new ShippingAddress(row.shipping_address),
    placedAt: row.created_at,
    cancellationReason: row.cancellation_reason,
    paymentId: row.payment_id,
    version: row.version,
    lines: lineRows.map((l) => OrderLine.of({
      sku: l.sku,
      productName: l.product_name,
      unitPriceMinor: l.unit_price_minor,
      currency: row.currency,
      quantity: l.quantity,
    })),
  });
}

/** OrderRepository port — PostgreSQL adapter. */
export function createOrderRepository(pool) {
  async function loadLines(orderIds) {
    const { rows } = await pool.query(
      'SELECT * FROM order_lines WHERE order_id = ANY($1) ORDER BY sku',
      [orderIds],
    );
    const byOrder = new Map(orderIds.map((id) => [id, []]));
    for (const row of rows) byOrder.get(row.order_id).push(row);
    return byOrder;
  }

  return {
    async insert(tx, order) {
      await tx.query(
        `INSERT INTO orders (id, customer_id, currency, status, total_minor, shipping_address,
                             cancellation_reason, payment_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [order.id, order.customerId, order.currency, order.status, order.total.amountMinor,
          order.shippingAddress.toJSON(), order.cancellationReason, order.paymentId, order.placedAt],
      );
      // One round trip for all lines
      await tx.query(
        `INSERT INTO order_lines (order_id, sku, product_name, unit_price_minor, quantity)
         SELECT $1, * FROM UNNEST($2::text[], $3::text[], $4::bigint[], $5::int[])`,
        [order.id,
          order.lines.map((l) => l.sku.value),
          order.lines.map((l) => l.productName),
          order.lines.map((l) => l.unitPrice.amountMinor),
          order.lines.map((l) => l.quantity.value)],
      );
    },

    /** Loads AND locks the order row for the rest of the transaction (saga handlers, Part 16). */
    async lockById(tx, id) {
      const { rows: [row] } = await tx.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
      if (!row) return null;
      const { rows: lineRows } = await tx.query('SELECT * FROM order_lines WHERE order_id = $1 ORDER BY sku', [id]);
      return toDomain(row, lineRows);
    },

    /** Persists the state-machine fields. Lines never change after placement. */
    async saveState(tx, order) {
      await tx.query(
        `UPDATE orders SET status = $2, cancellation_reason = $3, payment_id = $4,
                           version = version + 1, updated_at = now()
          WHERE id = $1`,
        [order.id, order.status, order.cancellationReason, order.paymentId],
      );
    },

    async findById(id) {
      const { rows: [row] } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
      if (!row) return null;
      const lines = await loadLines([id]);
      return toDomain(row, lines.get(id));
    },

    /** Part 36.3: optional status filter (index orders_customer_status_created_idx, migration 008) and
     *  ascending order (the same indexes, scanned backwards). */
    async listByCustomer(customerId, { limit, after, status, ascending = false }) {
      const params = [customerId];
      const where = ['customer_id = $1'];
      if (status) { params.push(status); where.push(`status = $${params.length}`); }
      if (after) {
        params.push(after.createdAt, after.id);
        where.push(`(created_at, id) ${ascending ? '>' : '<'} ($${params.length - 1}::timestamptz, $${params.length})`);
      }
      params.push(limit);
      const dir = ascending ? 'ASC' : 'DESC';
      // One static query with "$2 IS NULL OR status = $2" would keep the planner from using the status index.
      const { rows } = await pool.query(
        // security-ok: SQL-DYNAMIC only code constants are interpolated (columns, $n placeholders, ASC/DESC); every value is a parameter
        `SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY created_at ${dir}, id ${dir} LIMIT $${params.length}`,
        params,
      );
      if (rows.length === 0) return [];
      const lines = await loadLines(rows.map((r) => r.id));
      return rows.map((row) => toDomain(row, lines.get(row.id)));
    },
  };
}
