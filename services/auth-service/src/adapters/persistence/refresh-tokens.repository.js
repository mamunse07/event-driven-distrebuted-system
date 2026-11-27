const fromRow = (r) => r && ({
  id: r.id, familyId: r.family_id, userId: r.user_id, status: r.status,
  expiresAt: r.expires_at, familyExpiresAt: r.family_expires_at, rotatedAt: r.rotated_at,
});

export function createRefreshTokenRepository() {
  return {
    async insert(db, { id, familyId, userId, tokenHash, expiresAt, familyExpiresAt }) {
      await db.query(
        `INSERT INTO refresh_tokens (id, family_id, user_id, token_hash, status, expires_at, family_expires_at)
         VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6)`, [id, familyId, userId, tokenHash, expiresAt, familyExpiresAt]);
    },
    /** Locks the row: two refreshes with the same token are decided one after the other. */
    async findByHashForUpdate(tx, tokenHash) {
      return fromRow((await tx.query('SELECT * FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE', [tokenHash])).rows[0]);
    },
    async findByHash(db, tokenHash) {
      return fromRow((await db.query('SELECT * FROM refresh_tokens WHERE token_hash = $1', [tokenHash])).rows[0]);
    },
    async markRotated(tx, id, at) {
      await tx.query("UPDATE refresh_tokens SET status = 'ROTATED', rotated_at = $2 WHERE id = $1", [id, at]);
    },
    async revokeFamily(db, familyId, reason) {
      const { rowCount } = await db.query(
        "UPDATE refresh_tokens SET status = 'REVOKED', revoked_reason = $2 WHERE family_id = $1 AND status <> 'REVOKED'", [familyId, reason]);
      return rowCount;
    },
    async revokeAllForUser(db, userId, reason) {
      const { rowCount } = await db.query(
        "UPDATE refresh_tokens SET status = 'REVOKED', revoked_reason = $2 WHERE user_id = $1 AND status = 'ACTIVE'", [userId, reason]);
      return rowCount;
    },
    async purgeExpired(db, now, { batchSize = 5_000 } = {}) {
      const { rowCount } = await db.query(
        'DELETE FROM refresh_tokens WHERE id IN (SELECT id FROM refresh_tokens WHERE family_expires_at < $1 LIMIT $2)', [now, batchSize]);
      return rowCount;
    },
  };
}
