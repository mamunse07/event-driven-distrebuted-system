#!/usr/bin/env node
/**
 * Part 13 lab — "neither broker": a job queue in PostgreSQL with FOR UPDATE SKIP LOCKED.
 *
 * 20 000 jobs. N workers each claim a batch of 50 jobs, do the job's effect (an INSERT into
 * `effects`) and delete the jobs — all in ONE transaction. One worker connection is killed
 * mid-transaction to show what a crash does. Measured: jobs/s, duplicate effects, lost jobs.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-13/pg-queue-lab.js
 */
import pg from 'pg';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `pg_queue_lab_${process.pid}`;
const JOBS = 20_000;
const BATCH = 50;

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 20 });
pool.on('error', () => {});                         // the deliberately killed backend
await pool.query(`
  CREATE TABLE jobs (id BIGSERIAL PRIMARY KEY, payload JSONB NOT NULL, run_after TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE INDEX jobs_run_after_idx ON jobs (run_after);
  CREATE TABLE effects (job_id BIGINT NOT NULL, done_at TIMESTAMPTZ NOT NULL DEFAULT now());`);

async function worker(stop, killAfterBatches = Infinity) {
  const client = await pool.connect();
  client.on('error', () => {});
  let batches = 0;
  try {
    while (!stop.done) {
      await client.query('BEGIN');
      // Claim: rows locked by another worker are SKIPPED, not waited for → workers never block each other.
      const { rows } = await client.query(
        `SELECT id FROM jobs WHERE run_after <= now() ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [BATCH]);
      if (rows.length === 0) { await client.query('COMMIT'); stop.done = true; break; }
      const ids = rows.map((r) => r.id);
      await client.query('INSERT INTO effects (job_id) SELECT unnest($1::bigint[])', [ids]);   // the job's effect
      if (++batches === killAfterBatches) {
        // Simulate a crash: the server kills this backend mid-transaction → automatic ROLLBACK.
        await admin.query('SELECT pg_terminate_backend($1)', [client.processID]).catch(() => {});
        await client.query('SELECT 1').catch(() => {});   // observe the dead connection
        throw new Error('worker killed');
      }
      await client.query('DELETE FROM jobs WHERE id = ANY($1::bigint[])', [ids]);
      await client.query('COMMIT');
    }
  } catch (err) {
    if (err.message !== 'worker killed') throw err;
    return 'killed';
  } finally {
    client.release(true);
  }
  return 'finished';
}

const rows = [];
for (const workers of [1, 4, 8]) {
  await pool.query('TRUNCATE jobs, effects RESTART IDENTITY');
  await pool.query(`INSERT INTO jobs (payload) SELECT jsonb_build_object('n', g) FROM generate_series(1, ${JOBS}) g`);
  const stop = { done: false };
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: workers }, (_, i) => worker(stop, i === 0 && workers > 1 ? 20 : Infinity)));
  const seconds = (Date.now() - started) / 1000;
  const { rows: [r] } = await pool.query(`
    SELECT (SELECT count(*) FROM jobs)::int AS left,
           (SELECT count(DISTINCT job_id) FROM effects)::int AS done,
           (SELECT count(*) FROM effects)::int - (SELECT count(DISTINCT job_id) FROM effects)::int AS duplicates`);
  rows.push({
    workers, 'killed mid-transaction': results.filter((x) => x === 'killed').length,
    'jobs/s': Math.round(JOBS / seconds), 'jobs left': r.left, 'effects (unique)': r.done, 'duplicate effects': r.duplicates,
  });
}
console.table(rows);
await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
