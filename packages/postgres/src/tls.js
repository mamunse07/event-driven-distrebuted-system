import { accessSync, constants } from 'node:fs';

/**
 * Part 37 (the Part 34 gap): in production every connection to PostgreSQL is TLS with the server VERIFIED —
 * the certificate chains to the RDS CA bundle AND names the host we dialled (sslmode=verify-full). Without it a
 * restore into a new instance, a failover or a DR region is one DNS answer away from talking to the wrong server.
 *
 *   postgresql://order_service:…@shopflow-production-order.abc123.eu-central-1.rds.amazonaws.com:5432/order_db
 *     ?sslmode=verify-full&sslrootcert=/etc/shopflow/rds-ca/global-bundle.pem
 *
 * The host must be a name ON the certificate: the RDS endpoint, not our private alias
 * (postgres.production.shopflow.internal) — labs/part-37/tls-lab.sh shows the alias failing verify-full.
 * node-postgres reads sslrootcert itself (pg-connection-string); this check only makes a wrong URL fail at
 * startup, with a message, instead of at the first query — or never.
 */
export function checkDatabaseTls(connectionString, { required }) {
  if (!required) return;
  let url;
  try { url = new URL(connectionString); } catch { throw new Error('DATABASE_URL is not a URL'); }
  const mode = url.searchParams.get('sslmode');
  const ca = url.searchParams.get('sslrootcert');
  const problems = [];
  if (mode !== 'verify-full') problems.push(`sslmode=${mode ?? '(none)'} — must be verify-full`);
  if (!ca) problems.push('no sslrootcert — the RDS CA bundle must be named (it is not a public CA)');
  else {
    try { accessSync(ca, constants.R_OK); } catch { problems.push(`sslrootcert ${ca} is not readable (is the rds-ca ConfigMap mounted?)`); }
  }
  if (problems.length) throw new Error(`refusing a database connection without verified TLS (${url.hostname}): ${problems.join('; ')}`);
}

/** Default: required when NODE_ENV=production, unless DATABASE_TLS_REQUIRED=false says otherwise — which only the
 *  Kubernetes lab overlay does (an in-cluster PostgreSQL without TLS, Part 32). Visible, and greppable. */
export const tlsRequiredByDefault = () => (process.env.DATABASE_TLS_REQUIRED
  ? process.env.DATABASE_TLS_REQUIRED === 'true' : process.env.NODE_ENV === 'production');
