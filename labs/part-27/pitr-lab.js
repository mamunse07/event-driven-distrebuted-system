#!/usr/bin/env node
/**
 * Part 27.7 lab — the accidental DELETE, and point-in-time recovery (PITR) that undoes it.
 *
 *   1. WAL archiving on (archive_mode, archive_command → a directory standing in for object storage)
 *   2. 10 000 orders; BASE BACKUP; 5 000 more orders (only in the WAL archive); note T_good
 *   3. the accident: DELETE FROM orders; then 100 new orders arrive
 *   4. restore the base backup into a new data directory, replay the archived WAL up to T_good, promote
 *   5. check: 15 000 orders (not 0, not 15 100); how long did it take? And a logical dump for comparison.
 *
 * Needs root (it restarts the Ubuntu cluster 16/main to switch archive_mode on, and off again at the end).
 *   node labs/part-27/pitr-lab.js
 */
import pg from 'pg';
import { execSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const PRIMARY = 'postgresql://postgres:postgres@localhost:5432';
const RESTORED = 'postgresql://postgres:postgres@127.0.0.1:5434';
const DB = 'pitr_lab';
const BIN = '/usr/lib/postgresql/16/bin';
const ARCHIVE = '/var/lib/postgresql/walarchive';
const BASE = '/var/lib/postgresql/pitr_base';
const RESTORE = '/var/lib/postgresql/pitr_restore';
const asPostgres = (cmd) => execSync(`su postgres -s /bin/bash -c "${cmd.replaceAll('"', '\\"')}"`, { stdio: 'pipe' }).toString();
async function q(url, sql, params) {
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {});
  await c.connect();
  try { return await c.query(sql, params); } finally { await c.end().catch(() => {}); }
}
async function waitFor(fn, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return true; } catch { /* not yet */ } await sleep(200); }
  return false;
}
const restartPrimary = async () => { execSync('pg_ctlcluster 16 main restart', { stdio: 'pipe' }); await waitFor(async () => (await q(`${PRIMARY}/postgres`, 'SELECT 1')).rowCount === 1); };
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [Math.round(performance.now() - t), r]; };
const cleanupDirs = () => {
  try { asPostgres(`${BIN}/pg_ctl -D ${RESTORE} stop -m immediate`); } catch { /* not running */ }
  execSync(`rm -rf ${BASE} ${RESTORE} ${ARCHIVE}`);
};

const steps = [];
try {
  cleanupDirs();
  execSync(`mkdir -p ${ARCHIVE} && chown postgres:postgres ${ARCHIVE}`);
  await q(`${PRIMARY}/postgres`, "ALTER SYSTEM SET archive_mode = 'on'");
  await q(`${PRIMARY}/postgres`, `ALTER SYSTEM SET archive_command = 'test ! -f ${ARCHIVE}/%f && cp %p ${ARCHIVE}/%f'`);
  await restartPrimary();
  await q(`${PRIMARY}/postgres`, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await q(`${PRIMARY}/postgres`, `CREATE DATABASE ${DB}`);
  await q(`${PRIMARY}/${DB}`, "CREATE TABLE orders (id BIGINT PRIMARY KEY, total_minor BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  await q(`${PRIMARY}/${DB}`, 'INSERT INTO orders (id, total_minor) SELECT g, 1999 FROM generate_series(1, 10000) g');

  const [backupMs] = await timed(async () => asPostgres(`mkdir -p ${BASE} && PGPASSWORD=postgres ${BIN}/pg_basebackup -D ${BASE} -X stream -h 127.0.0.1 -p 5432 -U postgres -c fast`));
  steps.push({ step: 'base backup (whole cluster)', ms: backupMs, detail: `${execSync(`du -sm ${BASE}`).toString().split('\t')[0]} MB` });

  await q(`${PRIMARY}/${DB}`, 'INSERT INTO orders (id, total_minor) SELECT g, 2999 FROM generate_series(10001, 15000) g');   // after the backup
  const { rows: [{ t }] } = await q(`${PRIMARY}/${DB}`, "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS t");
  const T_GOOD = t;
  await sleep(1_000);
  await q(`${PRIMARY}/${DB}`, 'DELETE FROM orders');                                                     // the accident
  await q(`${PRIMARY}/${DB}`, 'INSERT INTO orders (id, total_minor) SELECT g, 999 FROM generate_series(20001, 20100) g');
  await q(`${PRIMARY}/postgres`, 'SELECT pg_switch_wal()');                                               // archive the last segment now
  await waitFor(async () => (await q(`${PRIMARY}/postgres`, 'SELECT last_archived_wal IS NOT NULL AND failed_count = 0 AS ok FROM pg_stat_archiver')).rows[0].ok);
  await sleep(1_000);
  const { rows: [now] } = await q(`${PRIMARY}/${DB}`, 'SELECT count(*)::int AS n FROM orders');
  steps.push({ step: 'after the accident, on the primary', ms: 0, detail: `${now.n} orders (the 15 000 are gone)` });

  // restore: base backup + archived WAL up to T_GOOD
  const [restoreMs] = await timed(async () => {
    execSync(`cp -a ${BASE} ${RESTORE} && cp /etc/postgresql/16/main/pg_hba.conf /etc/postgresql/16/main/pg_ident.conf ${RESTORE}/ && touch ${RESTORE}/postgresql.conf ${RESTORE}/recovery.signal && chown -R postgres:postgres ${RESTORE} && chmod 700 ${RESTORE}`);
    execSync(`cat >> ${RESTORE}/postgresql.auto.conf <<'EOF'
restore_command = 'cp ${ARCHIVE}/%f %p'
recovery_target_time = '${T_GOOD}'
recovery_target_action = 'promote'
archive_mode = 'off'
EOF`);
    try {
      asPostgres(`${BIN}/pg_ctl -D ${RESTORE} -l ${RESTORE}/log -o '-p 5434 -c listen_addresses=127.0.0.1 -c unix_socket_directories=/var/run/postgresql -c shared_preload_libraries=' start`);
    } catch (err) {
      console.error(execSync(`tail -n 30 ${RESTORE}/log`).toString());   // why the restored instance did not start
      throw err;
    }
    return waitFor(async () => (await q(`${RESTORED}/postgres`, 'SELECT NOT pg_is_in_recovery() AS ok')).rows[0].ok);
  });
  const { rows: [r] } = await q(`${RESTORED}/${DB}`, "SELECT count(*)::int AS n, count(*) FILTER (WHERE total_minor = 2999)::int AS after_backup, count(*) FILTER (WHERE total_minor = 999)::int AS after_accident FROM orders");
  steps.push({ step: `PITR: base backup + WAL replay to ${T_GOOD}`, ms: restoreMs, detail: `${r.n} orders (${r.after_backup} written after the backup, ${r.after_accident} after the accident)` });

  // logical dump of one service database, for comparison
  const [dumpMs] = await timed(async () => asPostgres(`PGPASSWORD=postgres ${BIN}/pg_dump -h 127.0.0.1 -p 5434 -U postgres -Fc -f /tmp/pitr_lab.dump ${DB}`));
  steps.push({ step: 'pg_dump -Fc of the restored service database', ms: dumpMs, detail: `${Math.round(statSync('/tmp/pitr_lab.dump').size / 1024)} KB — a copy of NOW, no point in time` });
  execSync('rm -f /tmp/pitr_lab.dump');
} finally {
  try { await q(`${PRIMARY}/postgres`, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); } catch { /* best effort */ }
  try { await q(`${PRIMARY}/postgres`, 'ALTER SYSTEM RESET archive_mode'); await q(`${PRIMARY}/postgres`, 'ALTER SYSTEM RESET archive_command'); await restartPrimary(); } catch { /* best effort */ }
  cleanupDirs();
}
console.log('Point-in-time recovery after DELETE FROM orders (PostgreSQL 16, local archive)');
console.table(steps);
process.exit(0);
