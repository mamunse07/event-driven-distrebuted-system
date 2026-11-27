import { Payment } from '../../domain/payment.js';

const toDomain = (r) => new Payment({
  id: r.id, orderId: r.order_id, amount: r.amount, currency: r.currency, status: r.status,
  providerRef: r.provider_ref, failureReason: r.failure_reason, refundId: r.refund_id, refundRef: r.refund_ref,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

export function createPaymentRepository(pool) {
  return {
    /**
     * Insert-if-absent, then lock. Two concurrent deliveries for the same order serialise
     * on the row lock; the second sees what the first committed.
     * @returns {Promise<{ payment: Payment, created: boolean }>}
     */
    async createOrLock(tx, payment) {
      const s = payment.toSnapshot();
      const { rowCount } = await tx.query(
        `INSERT INTO payments (id, order_id, amount, currency, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6) ON CONFLICT (order_id) DO NOTHING`,
        [s.id, s.orderId, s.amount, s.currency, s.status, s.createdAt],
      );
      const { rows } = await tx.query('SELECT * FROM payments WHERE order_id = $1 FOR UPDATE', [s.orderId]);
      return { payment: toDomain(rows[0]), created: rowCount === 1 };
    },

    async lockByOrderId(tx, orderId) {
      const { rows } = await tx.query('SELECT * FROM payments WHERE order_id = $1 FOR UPDATE', [orderId]);
      return rows[0] ? toDomain(rows[0]) : null;
    },

    async save(tx, payment) {
      const s = payment.toSnapshot();
      await tx.query(
        `UPDATE payments SET status = $2, provider_ref = $3, failure_reason = $4, refund_id = $5, refund_ref = $6,
                             updated_at = $7 WHERE id = $1`,
        [s.id, s.status, s.providerRef, s.failureReason, s.refundId ?? null, s.refundRef ?? null, s.updatedAt],
      );
    },

    /** Reconciliation candidates (Part 18.3), oldest first; uses payments_initiated_idx. */
    async findStaleInitiated(before, limit) {
      const { rows } = await pool.query(
        "SELECT order_id FROM payments WHERE status = 'INITIATED' AND updated_at < $1 ORDER BY created_at LIMIT $2",
        [before, limit]);
      return rows.map((r) => r.order_id);
    },

    async findByOrderId(pool, orderId) {
      const { rows } = await pool.query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
      return rows[0] ? toDomain(rows[0]) : null;
    },
  };
}
