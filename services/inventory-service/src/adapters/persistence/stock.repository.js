import { StockItem } from '../../domain/stock-item.js';

/** Stock persistence adapter. All write methods run inside the caller's transaction. */
export function createStockRepository(pool) {
  return {
    /**
     * Locks stock rows in SKU order (deadlock-free), THEN reads reservations,
     * so every committed reservation is visible (Part 3.2).
     * @returns {Promise<Map<string, StockItem>>}
     */
    async loadForUpdate(tx, skus) {
      const sorted = [...new Set(skus)].sort();
      const { rows: stockRows } = await tx.query(
        'SELECT sku, on_hand, version FROM stock_items WHERE sku = ANY($1) ORDER BY sku FOR UPDATE',
        [sorted],
      );
      const { rows: reservationRows } = await tx.query(
        'SELECT order_id, sku, quantity FROM reservations WHERE sku = ANY($1)',
        [sorted],
      );
      const items = new Map();
      for (const row of stockRows) {
        const reservations = reservationRows
          .filter((r) => r.sku === row.sku)
          .map((r) => ({ orderId: r.order_id, quantity: r.quantity }));
        items.set(row.sku, new StockItem({ sku: row.sku, onHand: row.on_hand, reservations, version: row.version }));
      }
      return items;
    },

    async insertReservations(tx, orderId, lines, expiresAt) {
      await tx.query(
        `INSERT INTO reservations (order_id, sku, quantity, expires_at)
         SELECT $1, * FROM UNNEST($2::text[], $3::int[]), (SELECT $4::timestamptz)
         ON CONFLICT (order_id, sku) DO NOTHING`,
        [orderId, lines.map((l) => l.sku), lines.map((l) => l.quantity), expiresAt],
      );
    },

    /** Orders with at least one expired reservation (sweeper, Part 16.5). No lock: a hint only. */
    async findOrdersWithExpiredReservations(db, now, limit) {
      const { rows } = await db.query(
        `SELECT order_id FROM reservations WHERE expires_at <= $1
          GROUP BY order_id ORDER BY min(expires_at) LIMIT $2`,
        [now, limit],
      );
      return rows.map((r) => r.order_id);
    },

    /** Expired reservation lines of one order. Call again AFTER loadForUpdate to decide under the lock. */
    async expiredSkus(db, orderId, now) {
      const { rows } = await db.query(
        'SELECT sku FROM reservations WHERE order_id = $1 AND expires_at <= $2 ORDER BY sku', [orderId, now]);
      return rows.map((r) => r.sku);
    },

    async deleteReservations(tx, orderId, skus) {
      await tx.query('DELETE FROM reservations WHERE order_id = $1 AND sku = ANY($2)', [orderId, skus]);
    },

    /** Persists on_hand and bumps the version; returns { sku → { productId, version } }. */
    async saveLevels(tx, items) {
      const result = new Map();
      for (const item of items) {
        const { rows: [row] } = await tx.query(
          `UPDATE stock_items SET on_hand = $2, version = version + 1, updated_at = now()
            WHERE sku = $1 RETURNING product_id, version`,
          [item.sku, item.onHand],
        );
        result.set(item.sku, { productId: row.product_id, version: row.version });
      }
      return result;
    },

    async insertMovement(tx, movement) {
      const { rowCount } = await tx.query(
        `INSERT INTO stock_movements (id, sku, delta, reason, order_id, actor, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT DO NOTHING`,
        [movement.id, movement.sku, movement.delta, movement.reason, movement.orderId ?? null,
          movement.actor, movement.note ?? null],
      );
      return rowCount === 1;
    },

    async findSaleMovements(tx, orderId, skus) {
      const { rows } = await tx.query(
        "SELECT sku FROM stock_movements WHERE reason = 'SALE' AND order_id = $1 AND sku = ANY($2)",
        [orderId, skus],
      );
      return new Set(rows.map((r) => r.sku));
    },

    /** Replicated data: create stock rows for SKUs announced by the catalog. */
    async ensureStockItems(tx, productId, skus) {
      const { rowCount } = await tx.query(
        `INSERT INTO stock_items (sku, product_id, on_hand)
         SELECT unnest($2::text[]), $1, 0
         ON CONFLICT (sku) DO NOTHING`,
        [productId, skus],
      );
      return rowCount;
    },

    /**
     * Part 20 (ADR-009): the movement LEDGER is the source of truth for on_hand; stock_items.on_hand
     * is its snapshot, kept in the same transaction. This finds SKUs where the two disagree —
     * a bug or a manual UPDATE. Empty result = the snapshot can be trusted.
     */
    async ledgerMismatches(db, { limit = 100 } = {}) {
      const { rows } = await db.query(
        `SELECT s.sku, s.on_hand, COALESCE(m.total, 0)::int AS ledger
           FROM stock_items s
           LEFT JOIN (SELECT sku, SUM(delta) AS total FROM stock_movements GROUP BY sku) m ON m.sku = s.sku
          WHERE s.on_hand <> COALESCE(m.total, 0)
          ORDER BY s.sku LIMIT $1`, [limit]);
      return rows.map((r) => ({ sku: r.sku, onHand: r.on_hand, ledger: r.ledger }));
    },

    /** Temporal query (Part 20): on_hand of a SKU as it was at `at`, folded from the ledger. */
    async onHandAt(db, sku, at) {
      const { rows: [row] } = await db.query(
        `SELECT COALESCE(SUM(delta), 0)::int AS on_hand, count(*)::int AS movements
           FROM stock_movements WHERE sku = $1 AND created_at <= $2`, [sku, at]);
      return { sku, at: new Date(at).toISOString(), onHand: row.on_hand, movements: row.movements };
    },

    async findLevel(db, sku) {
      const { rows: [row] } = await db.query(
        `SELECT s.sku, s.product_id, s.on_hand, s.version,
                COALESCE(SUM(r.quantity), 0)::int AS reserved
           FROM stock_items s LEFT JOIN reservations r ON r.sku = s.sku
          WHERE s.sku = $1
          GROUP BY s.sku`,
        [sku],
      );
      return row ?? null;
    },
  };
}
