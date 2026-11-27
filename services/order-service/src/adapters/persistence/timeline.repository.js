/** Order timeline (Part 19.4) — a synchronous read model: appended inside the write transaction. */
export function createTimelineRepository(pool) {
  return {
    async append(tx, entries) {
      for (const e of entries) {
        await tx.query('INSERT INTO order_timeline (order_id, status, reason, occurred_at) VALUES ($1, $2, $3, $4)',
          [e.orderId, e.status, e.reason ?? null, e.at]);
      }
    },
    async listByOrder(orderId) {
      const { rows } = await pool.query(
        'SELECT status, reason, occurred_at FROM order_timeline WHERE order_id = $1 ORDER BY id', [orderId]);
      return rows.map((r) => ({ status: r.status, reason: r.reason, at: r.occurred_at.toISOString() }));
    },
  };
}
