import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createMigrator, createPool, makeUnitOfWork, measureClockSkew, createClockGuard, DatabaseDeadlineError } from '../src/index.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `pgkit_test_${process.pid}`;
const URL_ = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const silent = { info() {} };
let admin;

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB}`);
});
afterAll(async () => {
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin.end();
});

describe('@shopflow/postgres', () => {
  it('three pods migrating at once apply each migration exactly once', async () => {
    const migrate = createMigrator({ migrationsDir: new URL('./fixtures/migrations/', import.meta.url) });
    await Promise.all([migrate(URL_, silent), migrate(URL_, silent), migrate(URL_, silent)]);
    const pool = createPool({ connectionString: URL_, max: 2, applicationName: 'test' });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM a');
    expect(rows[0].n).toBe(1);                       // 002 ran once — else a PK violation
    const applied = await pool.query('SELECT name FROM pgmigrations ORDER BY id');          // Part 28: node-pg-migrate's history
    expect(applied.rows.map((r) => r.name)).toEqual(['001_a', '002_b', '003_c_concurrent']);
    // Part 27: a no-transaction migration (CREATE INDEX CONCURRENTLY) ran, once, and left a VALID index
    const { rows: [idx] } = await pool.query("SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'a_concurrent_idx'");
    expect(idx.indisvalid).toBe(true);

    const uow = makeUnitOfWork(pool);
    await expect(uow(async (tx) => { await tx.query('INSERT INTO a VALUES (2)'); throw new Error('boom'); })).rejects.toThrow('boom');
    expect((await pool.query('SELECT count(*)::int AS n FROM a')).rows[0].n).toBe(1); // rolled back
    await pool.end();
  });
});

describe('Part 26.5 clock-skew guard', () => {
  const skewed = (ms) => ({ now: () => new Date(Date.now() + ms) });
  it('measures our clock against the database: same machine → near 0; a clock 5 min fast → ≈ −300 000 ms', async () => {
    const pool = createPool({ connectionString: URL_, max: 1, applicationName: 'clock' });
    const same = await measureClockSkew(pool);
    expect(Math.abs(same.offsetMs)).toBeLessThan(50);
    const fast = await measureClockSkew(pool, { clock: skewed(5 * 60_000) });
    expect(Math.abs(fast.offsetMs + 300_000)).toBeLessThan(50);
    await pool.end();
  });

  it('runs a job only with a recent measurement inside maxSkewMs; skips it otherwise', async () => {
    const pool = createPool({ connectionString: URL_, max: 1, applicationName: 'clock' });
    const runs = [];
    const good = createClockGuard({ pool, maxSkewMs: 1_000 });
    expect(good.ok()).toBe(false);                                     // nothing measured yet: not trusted
    await good.start();
    await good.run('sweep', async () => runs.push('good'));
    const bad = createClockGuard({ pool, clock: skewed(5 * 60_000), maxSkewMs: 1_000 });
    await bad.start();
    await bad.run('sweep', async () => runs.push('bad'));
    expect(runs).toEqual(['good']);
    expect(bad.stats.skipped).toBe(1);
    await good.stop(); await bad.stop();
    await pool.end();
  });
});

describe('Part 27.2 deadline-aware unit of work', () => {
  it('a statement cannot outlive the caller: pg_sleep(2) under a 150 ms deadline fails in ~150 ms as DEADLINE_EXCEEDED', async () => {
    const pool = createPool({ connectionString: URL_, max: 1, applicationName: 'uow' });
    const uow = makeUnitOfWork(pool);
    const t0 = performance.now();
    await expect(uow((tx) => tx.query('SELECT pg_sleep(2)'), { deadline: Date.now() + 150 })).rejects.toBeInstanceOf(DatabaseDeadlineError);
    expect(performance.now() - t0).toBeLessThan(600);
    // SET LOCAL ended with the transaction: the same connection is back at the pool default
    const { rows: [r] } = await pool.query('SHOW statement_timeout');
    expect(r.statement_timeout).toBe('5s');
    await expect(uow(async () => 'never', { deadline: Date.now() - 1 })).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    expect(await uow(async (tx) => (await tx.query('SELECT 1 AS one')).rows[0].one, { deadline: Date.now() + 1_000 })).toBe(1);
    await pool.end();
  });
});

describe('Part 27.2 pool behind PgBouncer', () => {
  it('behindPooler: no statement_timeout startup parameter — the server-side default (role/database) applies', async () => {
    await admin.query(`ALTER DATABASE ${DB} SET statement_timeout = '7s'`);   // in production: ALTER ROLE <service> SET …
    const direct = createPool({ connectionString: URL_, max: 1, applicationName: 'direct' });
    const pooled = createPool({ connectionString: URL_, max: 1, applicationName: 'pooled', behindPooler: true });
    expect((await direct.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('5s');
    expect((await pooled.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('7s');
    await direct.end(); await pooled.end();
    await admin.query(`ALTER DATABASE ${DB} RESET statement_timeout`);
  });

  it.skipIf(!process.env.PGBOUNCER_URL)('through a real PgBouncer: the default pool is refused, behindPooler connects', async () => {
    const url = process.env.PGBOUNCER_URL;                                   // e.g. postgresql://postgres:postgres@127.0.0.1:6432/postgres
    const plain = createPool({ connectionString: url, max: 1, applicationName: 'plain' });
    await expect(plain.query('SELECT 1')).rejects.toThrow(/unsupported startup parameter: statement_timeout/);
    const pooled = createPool({ connectionString: url, max: 1, applicationName: 'pooled', behindPooler: true });
    expect((await pooled.query('SELECT 1 AS one')).rows[0].one).toBe(1);
    await plain.end(); await pooled.end();
  });
});
