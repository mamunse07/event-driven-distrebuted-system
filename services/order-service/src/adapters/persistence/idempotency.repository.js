/**
 * IdempotencyStore port — PostgreSQL adapter (Part 5; expiry in Part 18.2).
 * The key lives in the SAME database and transaction as the order it protects (ADR-018):
 * a rolled-back checkout releases its key; a committed one can never lose it.
 */
export function createIdempotencyRepository(pool) {
  return {
    /** Only keys inside their window count; an expired key is as good as absent. */
    async find(customerId, key, now) {
      const { rows: [row] } = await pool.query(
        `SELECT request_hash, order_id FROM idempotency_keys
          WHERE customer_id = $1 AND idempotency_key = $2 AND expires_at > $3`,
        [customerId, key, now],
      );
      return row ? { requestHash: row.request_hash, orderId: row.order_id } : null;
    },

    /**
     * INSERT … ON CONFLICT: if another transaction holds the same key, PostgreSQL makes this
     * statement WAIT until that transaction commits or rolls back. Then:
     *   committed, still valid → no row → false (the caller replays the first order)
     *   committed but EXPIRED  → the key is taken over for this request → true
     *   rolled back            → our insert succeeds → true
     */
    async claim(tx, { customerId, key, requestHash, orderId, now, expiresAt }) {
      const { rowCount } = await tx.query(
        `INSERT INTO idempotency_keys (customer_id, idempotency_key, request_hash, order_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (customer_id, idempotency_key) DO UPDATE
            SET request_hash = EXCLUDED.request_hash, order_id = EXCLUDED.order_id,
                created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at
          WHERE idempotency_keys.expires_at <= $5`,
        [customerId, key, requestHash, orderId, now, expiresAt],
      );
      return rowCount === 1;
    },
  };
}

/** Hourly in the worker: expired keys go, in small batches (same shape as the inbox/outbox purges). */
export async function purgeExpiredIdempotencyKeys(db, { now, batchSize = 5_000, maxBatches = 100 }) {
  let total = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const { rowCount } = await db.query(
      `DELETE FROM idempotency_keys WHERE ctid IN (
         SELECT ctid FROM idempotency_keys WHERE expires_at <= $1 LIMIT $2)`, [now, batchSize]);
    total += rowCount;
    if (rowCount < batchSize) break;
  }
  return total;
}
