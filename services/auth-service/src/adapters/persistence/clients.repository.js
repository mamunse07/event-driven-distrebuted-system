export function createClientRepository(pool) {
  return {
    async find(clientId) {
      const { rows: [r] } = await pool.query('SELECT * FROM service_clients WHERE client_id = $1', [clientId]);
      return r && { clientId: r.client_id, secretHash: r.secret_hash, scopes: r.scopes, status: r.status };
    },
    async upsert({ clientId, secretHash, scopes }) {
      await pool.query(
        `INSERT INTO service_clients (client_id, secret_hash, scopes) VALUES ($1, $2, $3)
         ON CONFLICT (client_id) DO UPDATE SET secret_hash = EXCLUDED.secret_hash, scopes = EXCLUDED.scopes, status = 'ACTIVE'`,
        [clientId, secretHash, scopes]);
    },
  };
}
