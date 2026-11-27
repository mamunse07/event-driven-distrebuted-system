import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMigrator, assertMigrated } from '../src/index.js';

// Part 28.1: the migrator on node-pg-migrate — adoption of the old history, checked order, lock_timeout.
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const silent = { info() {}, warn() {}, error() {} };
let admin;
const dbs = [];
const dirs = [];
async function freshDb() {
  const name = `migrate_test_${process.pid}_${dbs.length}`;
  await admin.query(`CREATE DATABASE ${name}`);
  dbs.push(name);
  return ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
}
async function dirWith(files) {
  const d = await mkdtemp(join(tmpdir(), 'mig-'));
  dirs.push(d);
  for (const [f, sql] of Object.entries(files)) await writeFile(join(d, f), sql);
  return { url: pathToFileURL(`${d}/`), path: d };
}
async function q(url, sql, params) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
}

beforeAll(async () => { admin = new pg.Client({ connectionString: ADMIN_URL }); await admin.connect(); });
afterAll(async () => {
  for (const d of dbs) await admin.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await admin.end();
});

describe('Part 28.1 migrator on node-pg-migrate', () => {
  it('adopts the Part 10 history: nothing re-runs, new migrations are recorded in BOTH tables (rollback-safe)', async () => {
    const url = await freshDb();
    // a database migrated by the Part 10–27 runner
    await q(url, 'CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await q(url, 'CREATE TABLE a (id INT PRIMARY KEY)');
    await q(url, "INSERT INTO schema_migrations (name) VALUES ('001_a.sql')");
    const { url: dir } = await dirWith({ '001_a.sql': 'CREATE TABLE a (id INT PRIMARY KEY);', '002_b.sql': 'ALTER TABLE a ADD COLUMN b TEXT;' });
    const ran = await createMigrator({ migrationsDir: dir })(url, silent);
    expect(ran).toEqual(['002_b']);                                   // 001 was NOT re-run (it would fail: table exists)
    expect((await q(url, 'SELECT name FROM pgmigrations ORDER BY id')).map((r) => r.name)).toEqual(['001_a', '002_b']);
    expect((await q(url, 'SELECT name FROM schema_migrations ORDER BY name')).map((r) => r.name)).toEqual(['001_a.sql', '002_b.sql']);
  });

  it('refuses a migration that arrives AFTER a newer one ran (two branches merged) instead of applying it out of order', async () => {
    const url = await freshDb();
    const d = await dirWith({ '001_a.sql': 'CREATE TABLE a (id INT);', '003_c.sql': 'ALTER TABLE a ADD COLUMN c INT;' });
    await createMigrator({ migrationsDir: d.url })(url, silent);
    await writeFile(join(d.path, '002_b.sql'), 'ALTER TABLE a ADD COLUMN b INT;');          // merged later, older number
    await expect(createMigrator({ migrationsDir: d.url })(url, silent)).rejects.toThrow(/Not run migration 002_b is preceding already run migration 003_c/);
  });

  it('lock_timeout: a DDL behind a long transaction gives up, retries, and succeeds once the table is free', async () => {
    const url = await freshDb();
    await q(url, 'CREATE TABLE t (id INT)');
    const { url: dir } = await dirWith({ '001_add.sql': 'ALTER TABLE t ADD COLUMN x INT;' });
    const long = new pg.Client({ connectionString: url });
    await long.connect();
    await long.query('BEGIN');
    await long.query('SELECT * FROM t');                               // ACCESS SHARE held until COMMIT
    const warnings = [];
    const migrate = createMigrator({ migrationsDir: dir, lockTimeoutMs: 200, lockRetries: 5, retryDelayMs: 100 });
    const running = migrate(url, { ...silent, warn: (m) => warnings.push(m) });
    // meanwhile other sessions are NOT queued behind the waiting DDL for more than lock_timeout
    await new Promise((r) => { setTimeout(r, 50); });
    const t0 = performance.now();
    await q(url, 'SELECT count(*) FROM t');
    expect(performance.now() - t0).toBeLessThan(400);
    setTimeout(() => { long.query('COMMIT').then(() => long.end()); }, 600);
    expect(await running).toEqual(['001_add']);
    expect(warnings.some((w) => w.includes('lock_timeout'))).toBe(true);
  });

  it('refuses the Part 27 .sql no-transaction marker; assertMigrated names what is missing', async () => {
    const url = await freshDb();
    const { url: dir } = await dirWith({ '001_x.sql': '-- shopflow:no-transaction\nCREATE INDEX CONCURRENTLY i ON t (id);' });
    await expect(createMigrator({ migrationsDir: dir })(url, silent)).rejects.toThrow(/pgm.noTransaction/);
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await expect(assertMigrated(db, ['007_payment_token_enc.sql'])).rejects.toThrow(/missing migration\(s\) 007_payment_token_enc/);
    await db.end();
  });
});
