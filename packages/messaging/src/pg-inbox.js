/**
 * Idempotent consumer — the INBOX pattern for PostgreSQL consumers.
 *
 * The "already processed?" record and the business change commit in the SAME
 * transaction, so a crash can never leave one without the other (Part 8 lab, scenario 4).
 *
 * Required table (add as a migration in each consuming service):
 *
 *   CREATE TABLE processed_messages (
 *     consumer      TEXT        NOT NULL,
 *     message_id    TEXT        NOT NULL,
 *     message_type  TEXT        NOT NULL,
 *     processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
 *     PRIMARY KEY (consumer, message_id)
 *   );
 */
export const PROCESSED_MESSAGES_DDL = `
CREATE TABLE IF NOT EXISTS processed_messages (
  consumer      TEXT        NOT NULL,
  message_id    TEXT        NOT NULL,
  message_type  TEXT        NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id)
);
CREATE INDEX IF NOT EXISTS processed_messages_processed_at_idx ON processed_messages (processed_at);`;

export function createPgInbox({ consumer }) {
  return {
    /**
     * Runs work(tx) only if (consumer, messageId) was never processed.
     * Must be called inside the caller's transaction. A concurrent duplicate blocks on the
     * primary key until the first transaction finishes, then sees the conflict.
     * @returns {Promise<{ duplicate: true } | { duplicate: false, result: any }>}
     */
    async runOnce(tx, { messageId, messageType }, work) {
      const { rowCount } = await tx.query(
        `INSERT INTO processed_messages (consumer, message_id, message_type)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [consumer, messageId, messageType],
      );
      if (rowCount === 0) return { duplicate: true };
      return { duplicate: false, result: await work(tx) };
    },
  };
}

/**
 * Inbox retention. A processed_messages row only has to live as long as a DUPLICATE of
 * that message can still arrive: retry budget + DLQ replay window + outbox resend window.
 * ShopFlow: longest retry budget ≈ 13 min, DLQ replay SLA 7 days → keep 14 days.
 * Deletes in small batches so the janitor never holds long locks or bloats WAL in one go.
 * Safe to run on every replica at once (DELETE is idempotent), wasteful but harmless.
 *
 * @returns {Promise<number>} rows deleted
 */
export async function purgeProcessedMessages(pool, { consumer, olderThan, batchSize = 5_000, maxBatches = 100 }) {
  let total = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const { rowCount } = await pool.query(
      `DELETE FROM processed_messages
        WHERE ctid IN (SELECT ctid FROM processed_messages
                        WHERE consumer = $1 AND processed_at < $2
                        LIMIT $3)`,
      [consumer, olderThan, batchSize],
    );
    total += rowCount;
    if (rowCount < batchSize) break;
  }
  return total;
}
