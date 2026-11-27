#!/usr/bin/env node
/**
 * Part 28.1 lab — three pods start at once and all run the migrations. One migration builds an index
 * CONCURRENTLY (no transaction). What does each runner do?
 *
 *   A. node-pg-migrate, advisoryLockMode 'fail' (its default)
 *   B. node-pg-migrate, advisoryLockMode 'wait' (blocks in pg_advisory_lock)
 *   C. @shopflow/postgres createMigrator (node-pg-migrate inside; we poll pg_try_advisory_lock, noLock)
 *   D. like B, but the migration uses createIndexConcurrently (drops an INVALID index before building)
 *
 * Each variant runs ROUNDS times (fresh database each time): deadlocks are timing-dependent.
 * Counted per variant: runners that succeeded, the errors of the others, whether the index is VALID,
 * and how long until every runner returned.
 *   node labs/part-28/migrator-lab.js
 */
import pg from 'pg';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runner } from 'node-pg-migrate';
import { createMigrator } from '@shopflow/postgres';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
const dir = await mkdtemp(join(tmpdir(), 'migrator-lab-'));
await writeFile(join(dir, '001_orders.sql'), `CREATE TABLE orders (id BIGINT PRIMARY KEY, customer_id TEXT NOT NULL);
INSERT INTO orders SELECT g, 'c' || (g % 5000) FROM generate_series(1, 300000) g;`);
await writeFile(join(dir, '002_orders_customer_idx.js'), `export const up = (pgm) => {
  pgm.noTransaction();
  pgm.sql('CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_customer_idx ON orders (customer_id)');
};`);
const helperDir = await mkdtemp(join(tmpdir(), 'migrator-lab-h-'));
await writeFile(join(helperDir, '001_orders.sql'), `CREATE TABLE orders (id BIGINT PRIMARY KEY, customer_id TEXT NOT NULL);
INSERT INTO orders SELECT g, 'c' || (g % 5000) FROM generate_series(1, 300000) g;`);
await writeFile(join(helperDir, '002_orders_customer_idx.js'), `import { createIndexConcurrently } from '${new URL('../../packages/postgres/src/index.js', import.meta.url).href}';
export const up = async (pgm) => {
  pgm.noTransaction();
  await createIndexConcurrently(pgm, 'orders_customer_idx', 'ON orders (customer_id)');
};`);
const ROUNDS = Number(process.env.ROUNDS ?? 4);

async function round(label, runOne, i) {
  const db = `migrator_lab_${process.pid}_${label[0].toLowerCase()}${i}`;
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${db}`);
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${db}`);
  const t0 = performance.now();
  const results = await Promise.allSettled([0, 1, 2].map(() => Promise.race([
    runOne(url),
    new Promise((_, rej) => { setTimeout(() => rej(new Error('still running after 20 s')), 20_000); }),
  ])));
  const ms = Math.round(performance.now() - t0);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const { rows: [idx] } = await c.query(`SELECT bool_and(i.indisvalid) AS valid, count(*)::int AS n FROM pg_index i
    JOIN pg_class x ON x.oid = i.indexrelid WHERE x.relname = 'orders_customer_idx'`);
  const { rows: [m] } = await c.query("SELECT count(*)::int AS n FROM pgmigrations WHERE name = '002_orders_customer_idx'");
  await c.end();
  await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);
  return { results, ms, valid: idx.n > 0 && idx.valid, recorded: m.n === 1 };
}

async function variant(label, runOne) {
  const rounds = [];
  for (let i = 0; i < ROUNDS; i += 1) rounds.push(await round(label, runOne, i));
  const errors = rounds.flatMap((r) => r.results.filter((x) => x.status === 'rejected').map((x) => x.reason.message.split('\n')[0].slice(0, 60)));
  return {
    runner: label,
    'pods ok / started': `${rounds.reduce((n, r) => n + r.results.filter((x) => x.status === 'fulfilled').length, 0)}/${ROUNDS * 3}`,
    'errors of the others': [...new Set(errors)].join(' | ') || '—',
    'rounds: index VALID': `${rounds.filter((r) => r.valid).length}/${ROUNDS}`,
    'rounds: INVALID but marked applied': rounds.filter((r) => !r.valid && r.recorded).length,
    'max ms': Math.max(...rounds.map((r) => r.ms)),
  };
}

const npm = (mode, d = dir) => (url) => runner({ databaseUrl: url, dir: d, migrationsTable: 'pgmigrations', direction: 'up', singleTransaction: false, advisoryLockMode: mode, logger: quiet });
const rows = [
  await variant('A. node-pg-migrate, lock mode fail', npm('fail')),
  await variant('B. node-pg-migrate, lock mode wait', npm('wait')),
  await variant('C. createMigrator (poll + noLock)', (url) => createMigrator({ migrationsDir: pathToFileURL(`${dir}/`) })(url, quiet)),
  await variant('D. lock mode wait + createIndexConcurrently', npm('wait', helperDir)),
];
console.log(`Three pods start at once; migration 002 is CREATE INDEX CONCURRENTLY on 300 000 rows; ${ROUNDS} rounds each`);
console.table(rows);
await rm(dir, { recursive: true, force: true });
await rm(helperDir, { recursive: true, force: true });
await admin.end();
