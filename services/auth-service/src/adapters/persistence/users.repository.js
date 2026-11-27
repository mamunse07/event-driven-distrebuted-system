const fromRow = (r) => r && ({ id: r.id, email: r.email, passwordHash: r.password_hash, roles: r.roles, status: r.status });

export function createUserRepository(pool) {
  return {
    /** @returns {Promise<boolean>} false when the e-mail is taken */
    async insert({ id, email, passwordHash, roles = ['customer'] }) {
      const { rowCount } = await pool.query(
        `INSERT INTO users (id, email, password_hash, roles) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING`,
        [id, email, passwordHash, roles]);
      return rowCount === 1;
    },
    async findByEmail(email) { return fromRow((await pool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0]); },
    async findById(db, id) { return fromRow((await db.query('SELECT * FROM users WHERE id = $1', [id])).rows[0]); },
    async updatePasswordHash(id, passwordHash) {
      await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, passwordHash]);
    },
    async setRoles(email, roles) {
      const { rows } = await pool.query('UPDATE users SET roles = $2 WHERE email = $1 RETURNING id, roles', [email, roles]);
      return rows[0] ?? null;
    },
  };
}
