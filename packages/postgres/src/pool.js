import pg from 'pg';
import { observePool, histogram, LATENCY_BUCKETS } from '@shopflow/observability';
import { checkDatabaseTls, tlsRequiredByDefault } from './tls.js';

// BIGINT → number, but fail loudly if it ever exceeds the safe range.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT ${value} exceeds Number.MAX_SAFE_INTEGER`);
  return n;
});

/**
 * @param {object} o
 * @param {boolean} [o.behindPooler]  Part 27.2: the URL points to PgBouncer (transaction pooling). PgBouncer refuses
 *   unknown startup parameters ("unsupported startup parameter: statement_timeout" — every connection failed in the
 *   lab), so the default timeout must come from the server instead: ALTER ROLE <service> SET statement_timeout = '5s'.
 *   Per-request deadlines still work: unitOfWork uses SET LOCAL, which is transaction-scoped.
 */
export function createPool({
  connectionString, max, applicationName, statementTimeoutMs = 5_000, behindPooler = false, requireVerifiedTls = tlsRequiredByDefault(),
}) {
  checkDatabaseTls(connectionString, { required: requireVerifiedTls });        // Part 37
  const pool = new pg.Pool({
    connectionString,
    max,
    application_name: applicationName,   // visible in pg_stat_activity (PgBouncer passes it on)
    connectionTimeoutMillis: 2_000,      // fail fast when the pool is exhausted
    idleTimeoutMillis: 30_000,
    ...(behindPooler ? {} : { statement_timeout: statementTimeoutMs }),   // no query may run forever
  });
  observePool(pool, applicationName ?? 'default');      // Part 29.4: db_client_connections{state}
  return pool;
}

/** Part 29.4: how long business transactions take, and how they end (a rising rollback share is a signal). */
const txDuration = () => histogram({
  name: 'db_transaction_duration_seconds', help: 'unitOfWork transactions, BEGIN to COMMIT/ROLLBACK',
  labelNames: ['outcome'], buckets: LATENCY_BUCKETS,
});

/** UnitOfWork port implementation: one transaction per call. */
/** The caller's deadline passed while (or before) its transaction ran. HTTP: 504 (Part 25.6). */
export class DatabaseDeadlineError extends Error {
  constructor(message, { cause } = {}) { super(message, { cause }); this.name = 'DatabaseDeadlineError'; this.code = 'DEADLINE_EXCEEDED'; }
}
const MIN_STATEMENT_MS = 50;

/**
 * UnitOfWork port: one transaction per call.
 * Part 27.2 (the Part 25 gap): with { deadline } (epoch ms, e.g. req.context.deadline), the transaction gets
 * SET LOCAL statement_timeout = the time left, so no statement outlives the caller. SET LOCAL ends with the
 * transaction — safe behind PgBouncer's transaction pooling, where a plain SET would leak to other clients.
 */
export function makeUnitOfWork(pool) {
  return async function unitOfWork(work, { deadline } = {}) {
    if (deadline !== undefined && deadline - Date.now() < MIN_STATEMENT_MS) {
      throw new DatabaseDeadlineError('no time left for the transaction');
    }
    const client = await pool.connect();
    const end = txDuration().startTimer();
    let outcome = 'rollback';
    try {
      await client.query('BEGIN');
      if (deadline !== undefined) {
        await client.query(`SET LOCAL statement_timeout = ${Math.max(MIN_STATEMENT_MS, Math.floor(deadline - Date.now()))}`);
      }
      const result = await work(client);
      await client.query('COMMIT');
      outcome = 'commit';
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (deadline !== undefined && err.code === '57014') {          // query_canceled by statement_timeout
        throw new DatabaseDeadlineError('the transaction ran past the caller\'s deadline', { cause: err });
      }
      throw err;
    } finally {
      end({ outcome });
      client.release();
    }
  };
}

export async function ping(pool, timeoutMs = 1_000) {
  await Promise.race([
    pool.query('SELECT 1'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('db ping timeout')), timeoutMs).unref()),
  ]);
}
