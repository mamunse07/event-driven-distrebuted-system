import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { checkDatabaseTls, tlsRequiredByDefault } from './tls.js';
import { runner } from 'node-pg-migrate';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Schema migrations — node-pg-migrate since Part 28 (Parts 10–27: a 40-line runner of our own).
 *
 * What node-pg-migrate adds: an ordered history that is CHECKED (a migration from an older branch that
 * arrives after newer ones ran is refused, not silently applied out of order), JS migrations with
 * pgm.noTransaction(), optional down migrations, dry runs, a CLI for local work.
 *
 * What this wrapper keeps or adds around it (each one found by a lab or test):
 * - LOCK BY POLLING (Part 27): node-pg-migrate either fails when another runner holds the lock ('fail',
 *   the default) or blocks in pg_advisory_lock() ('wait'). Blocking keeps a snapshot open, and CREATE
 *   INDEX CONCURRENTLY run by the lock holder waits for it → deadlock (labs/part-28/migrator-lab.js).
 *   We take the lock ourselves with pg_try_advisory_lock every 200 ms and run node-pg-migrate with noLock
 *   on the SAME connection.
 * - lock_timeout (Part 28.2): every DDL statement waits at most `lockTimeoutMs` for its table lock. A DDL
 *   waiting behind a long transaction blocks every query queued behind IT (labs/part-28/ddl-lock-lab.js).
 *   On lock_not_available the failed migration has rolled back; we wait and try again, `lockRetries` times.
 * - History adoption + dual write (Part 28.1/28.6): on the first run, schema_migrations (our old table) is
 *   copied into pgmigrations. Until 0.30 we ALSO record new migrations in schema_migrations, so rolling
 *   the code back to a 0.27 image does not re-run them.
 * - No-transaction migrations are .js files that call pgm.noTransaction(). A .sql file with the Part 27
 *   marker `-- shopflow:no-transaction` is refused: node-pg-migrate would wrap it in a transaction.
 *
 * @param {object} o
 * @param {URL} o.migrationsDir  directory URL ending with '/'
 */
export function createMigrator({ migrationsDir, lockId = 727_001, lockTimeoutMs = 3_000, lockRetries = 5, retryDelayMs = 1_000 }) {
  const dir = fileURLToPath(migrationsDir);
  return async function migrate(connectionString, logger = console) {
    const log = {
      info: (m) => logger.info?.(`[migrate] ${m}`),
      warn: (m) => (logger.warn ?? logger.info)?.call(logger, `[migrate] ${m}`),
      error: (m) => (logger.error ?? logger.info)?.call(logger, `[migrate] ${m}`),
      debug: () => {},
    };
    await refuseOldNoTransactionMarker(dir);
    checkDatabaseTls(connectionString, { required: tlsRequiredByDefault() });   // Part 37: the migration Job too
    const client = new pg.Client({ connectionString, application_name: 'migrate' });
    client.on('error', () => {});                       // a killed session surfaces as a failed query
    await client.connect();
    try {
      while (!(await client.query('SELECT pg_try_advisory_lock($1) AS ok', [lockId])).rows[0].ok) await sleep(200);
      await client.query(`SET lock_timeout = ${Number(lockTimeoutMs)}`);
      await adoptLegacyHistory(client, log);
      for (let attempt = 1; ; attempt += 1) {
        try {
          const ran = await runner({
            dbClient: client, dir, migrationsTable: 'pgmigrations', direction: 'up',
            noLock: true, singleTransaction: false, checkOrder: true, logger: log,
          });
          await recordLegacyHistory(client, ran.map((m) => m.path));
          for (const m of ran) log.info(`applied ${m.name}`);
          return ran.map((m) => m.name);
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});   // node-pg-migrate leaves a failed BEGIN open on an external client
          if (lockNotAvailable(err) && attempt <= lockRetries) {
            log.warn(`lock_timeout (${lockTimeoutMs} ms): another transaction holds the table; retry ${attempt}/${lockRetries}`);
            await sleep(retryDelayMs * attempt);
            continue;
          }
          throw new Error(`migration failed: ${err.message}`, { cause: err });
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [lockId]).catch(() => {});
      await client.end().catch(() => {});
    }
  };
}

const lockNotAvailable = (err) => {
  for (let e = err; e; e = e.cause) if (e.code === '55P03') return true;
  return false;
};

async function refuseOldNoTransactionMarker(dir) {
  for (const f of await readdir(dir)) {
    if (f.endsWith('.sql') && (await readFile(`${dir}/${f}`, 'utf8')).startsWith('-- shopflow:no-transaction')) {
      throw new Error(`${f}: no-transaction migrations are .js files with pgm.noTransaction() since Part 28`);
    }
  }
}

/** First run under node-pg-migrate: copy our Part 10 history (names with .sql) into pgmigrations. */
async function adoptLegacyHistory(client, log) {
  const { rows: [t] } = await client.query(
    "SELECT to_regclass('schema_migrations') IS NOT NULL AS legacy, to_regclass('pgmigrations') IS NOT NULL AS current");
  if (!t.legacy || t.current) return;
  await client.query('BEGIN');
  await client.query('CREATE TABLE pgmigrations (id SERIAL PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL)');
  const { rowCount } = await client.query(
    `INSERT INTO pgmigrations (name, run_on)
     SELECT regexp_replace(name, '\\.(sql|js)$', ''), applied_at FROM schema_migrations ORDER BY applied_at, name`);
  await client.query('COMMIT');
  log.info(`adopted ${rowCount} migrations from schema_migrations`);
}

/** Transition (remove in 0.30): keep the old table complete, so an older image's migrator skips them. */
async function recordLegacyHistory(client, paths) {
  if (!paths.length) return;
  const { rows: [t] } = await client.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS legacy");
  if (!t.legacy) return;
  for (const p of paths) {
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING', [p.split('/').pop()]);
  }
}

/**
 * Startup gate (Part 28.4): a release that needs a migration refuses to start before it ran — the old
 * pods keep serving, the rollout waits. Accepts names with or without extension.
 */
export async function assertMigrated(db, required) {
  const names = required.map((n) => n.replace(/\.(sql|js)$/, ''));
  const { rows } = await db.query('SELECT name FROM pgmigrations WHERE name = ANY($1)', [names]).catch((err) => {
    if (err.code === '42P01') return { rows: [] };      // no pgmigrations yet
    throw err;
  });
  const missing = names.filter((n) => !rows.some((r) => r.name === n));
  if (missing.length) throw new Error(`database schema is behind this release: missing migration(s) ${missing.join(', ')}; run the migration job first`);
}

/**
 * For .js migrations: CREATE INDEX CONCURRENTLY that survives a failed earlier attempt (Part 28.4).
 * A failed CONCURRENTLY build leaves an INVALID index behind; `IF NOT EXISTS` would then skip the build
 * and leave a useless index that every write still maintains. Drop an invalid one first, then build.
 *   export const up = async (pgm) => { pgm.noTransaction(); await createIndexConcurrently(pgm, 'outbox_parked_idx', 'ON outbox (seq) WHERE …'); };
 */
export async function createIndexConcurrently(pgm, name, definition) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`index name ${name}: lower-case identifier expected`);
  const invalid = await pgm.db.select(
    `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace AND NOT i.indisvalid`, [name]);
  if (invalid.length) pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ${definition}`);
}
