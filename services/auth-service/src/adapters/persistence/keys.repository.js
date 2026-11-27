const fromRow = (r) => r && ({ kid: r.kid, state: r.state, publicJwk: r.public_jwk, privateJwkEnc: r.private_jwk_enc, createdAt: r.created_at, retiredAt: r.retired_at });

export function createKeyRepository(pool) {
  return {
    async insert({ kid, state, publicJwk, privateJwkEnc, at }) {
      await pool.query(
        `INSERT INTO signing_keys (kid, state, public_jwk, private_jwk_enc, created_at, activated_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [kid, state, publicJwk, privateJwkEnc, at, state === 'ACTIVE' ? at : null]);
    },
    async active() { return fromRow((await pool.query("SELECT * FROM signing_keys WHERE state = 'ACTIVE'")).rows[0]); },
    async published({ now, retireAfterMs }) {
      const { rows } = await pool.query(
        `SELECT * FROM signing_keys
          WHERE state IN ('PENDING', 'ACTIVE') OR (state = 'RETIRED' AND retired_at > $1)
          ORDER BY created_at`, [new Date(now.getTime() - retireAfterMs)]);
      return rows.map(fromRow);
    },
    async all() { return (await pool.query('SELECT kid, state, created_at, activated_at, retired_at FROM signing_keys ORDER BY created_at')).rows; },
    /** One transaction: the old ACTIVE key retires in the same instant the PENDING one activates. */
    async promoteAndPrune({ now, publishBeforeUseMs, retireAfterMs }) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT pg_advisory_xact_lock(727023)');      // one promoter at a time (every replica runs it)
        const { rows: [pending] } = await c.query(
          "SELECT kid FROM signing_keys WHERE state = 'PENDING' AND created_at <= $1 ORDER BY created_at LIMIT 1",
          [new Date(now.getTime() - publishBeforeUseMs)]);
        let retired = null;
        if (pending) {
          ({ rows: [retired] } = await c.query("UPDATE signing_keys SET state = 'RETIRED', retired_at = $1 WHERE state = 'ACTIVE' RETURNING kid", [now]));
          await c.query("UPDATE signing_keys SET state = 'ACTIVE', activated_at = $2 WHERE kid = $1", [pending.kid, now]);
        }
        const { rowCount: deleted } = await c.query(
          "DELETE FROM signing_keys WHERE state = 'RETIRED' AND retired_at <= $1", [new Date(now.getTime() - retireAfterMs)]);
        await c.query('COMMIT');
        return { activated: pending?.kid ?? null, retired: retired?.kid ?? null, deleted };
      } catch (err) { await c.query('ROLLBACK'); throw err; } finally { c.release(); }
    },
  };
}
