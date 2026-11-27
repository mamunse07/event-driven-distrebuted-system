#!/usr/bin/env node
/**
 * Part 27.6 lab — FAILOVER, for real: the primary crashes, the replica is promoted. What did we lose?
 *
 * For each replication mode (async, then synchronous):
 *   1. a fresh streaming replica (pg_basebackup -R, port 5433)
 *   2. 4 writers insert ids as fast as they can; an id counts as ACKNOWLEDGED when COMMIT returned
 *   3. after 1 s the replication connection is cut (iptables), writers keep going for 2 s
 *   4. the primary CRASHES (pg_ctlcluster … stop -m immediate) — like a lost machine or AZ
 *   5. the replica is promoted; we count acknowledged ids that the new primary does not have (RPO)
 *   6. the old primary is started again and compared: what does it have that the new one does not?
 *
 * Needs root (iptables, pg_ctl as postgres) and the Ubuntu cluster 16/main on 5432.
 *   node labs/part-27/failover-lab.js
 * The primary is restarted and every iptables rule removed in `finally`.
 */
import pg from 'pg';
import { execFileSync, execSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const PRIMARY = 'postgresql://postgres:postgres@localhost:5432';
const REPLICA = 'postgresql://postgres:postgres@127.0.0.1:5433';
const DB = 'failover_lab';
const RDIR = '/var/lib/postgresql/failover_replica';
const BIN = '/usr/lib/postgresql/16/bin';
const asPostgres = (cmd) => execSync(`su postgres -s /bin/bash -c "${cmd}"`, { stdio: 'pipe' }).toString();
const rules = [];
const drop = (spec) => { execFileSync('iptables', ['-I', 'INPUT', ...spec, '-j', 'DROP']); rules.push(spec); };
const heal = () => { while (rules.length) { const s = rules.pop(); try { execFileSync('iptables', ['-D', 'INPUT', ...s, '-j', 'DROP']); } catch { /* gone */ } } };
process.on('exit', heal);

async function q(url, sql, params) {
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {});
  await c.connect();
  try { return await c.query(sql, params); } finally { await c.end().catch(() => {}); }
}
async function waitFor(fn, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return true; } catch { /* not yet */ } await sleep(100); }
  return false;
}
function stopReplica() { try { asPostgres(`${BIN}/pg_ctl -D ${RDIR} stop -m immediate`); } catch { /* not running */ } execSync(`rm -rf ${RDIR}`); }

async function run(mode) {
  stopReplica();
  await q(`${PRIMARY}/postgres`, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await q(`${PRIMARY}/postgres`, `CREATE DATABASE ${DB}`);
  await q(`${PRIMARY}/${DB}`, 'CREATE TABLE acks (id BIGINT PRIMARY KEY)');
  execSync(`mkdir -p ${RDIR} && chown postgres:postgres ${RDIR} && chmod 700 ${RDIR}`);
  asPostgres(`PGPASSWORD=postgres ${BIN}/pg_basebackup -D ${RDIR} -R -X stream -h 127.0.0.1 -p 5432 -U postgres -c fast`);
  execSync(`cp /etc/postgresql/16/main/pg_hba.conf /etc/postgresql/16/main/pg_ident.conf ${RDIR}/ && touch ${RDIR}/postgresql.conf && chown postgres:postgres ${RDIR}/*.conf`);
  asPostgres(`${BIN}/pg_ctl -D ${RDIR} -l ${RDIR}/log -o '-p 5433 -c listen_addresses=127.0.0.1 -c unix_socket_directories=/var/run/postgresql -c shared_preload_libraries=' start`);
  await waitFor(async () => (await q(`${REPLICA}/${DB}`, 'SELECT count(*) FROM acks')).rowCount === 1);
  await q(`${PRIMARY}/postgres`, `ALTER SYSTEM SET synchronous_standby_names = '${mode === 'sync' ? 'walreceiver' : ''}'`);
  await q(`${PRIMARY}/postgres`, 'SELECT pg_reload_conf()');
  await sleep(500);

  // writers
  const acked = new Set();
  const ackedAt = [];
  let nextId = 1;
  let writing = true;
  const writers = Array.from({ length: 4 }, async () => {
    const c = new pg.Client({ connectionString: `${PRIMARY}/${DB}`, query_timeout: 20_000 });
    c.on('error', () => {});
    await c.connect();
    while (writing) {
      const id = nextId; nextId += 1;
      try { await c.query('INSERT INTO acks (id) VALUES ($1)', [id]); acked.add(id); ackedAt.push(performance.now()); } catch { break; }
    }
    await c.end().catch(() => {});
  });
  await sleep(1_000);
  const { rows: [rep] } = await q(`${PRIMARY}/postgres`, 'SELECT client_port FROM pg_stat_replication LIMIT 1');
  const cutAt = performance.now();
  drop(['-p', 'tcp', '--sport', String(rep.client_port), '--dport', '5432']);
  drop(['-p', 'tcp', '--sport', '5432', '--dport', String(rep.client_port)]);
  await sleep(2_000);
  const ackedDuringCut = ackedAt.filter((t) => t > cutAt).length;
  execSync('pg_ctlcluster 16 main stop -m immediate', { stdio: 'pipe' });           // the primary is gone
  const crashAt = performance.now();
  writing = false;
  await Promise.race([Promise.all(writers), sleep(3_000)]);
  heal();
  asPostgres(`${BIN}/pg_ctl -D ${RDIR} promote`);
  await waitFor(async () => (await q(`${REPLICA}/postgres`, 'SELECT NOT pg_is_in_recovery() AS ok')).rows[0].ok);
  const promotedMs = Math.round(performance.now() - crashAt);

  const { rows: onNew } = await q(`${REPLICA}/${DB}`, 'SELECT id FROM acks');
  const newIds = new Set(onNew.map((r) => Number(r.id)));
  const lost = [...acked].filter((id) => !newIds.has(id)).length;

  execSync('pg_ctlcluster 16 main start', { stdio: 'pipe' });                      // the old primary comes back
  await waitFor(async () => (await q(`${PRIMARY}/postgres`, 'SELECT 1')).rowCount === 1);
  const { rows: onOld } = await q(`${PRIMARY}/${DB}`, 'SELECT id FROM acks');
  const onlyOld = onOld.filter((r) => !newIds.has(Number(r.id))).length;

  await q(`${PRIMARY}/postgres`, "ALTER SYSTEM SET synchronous_standby_names = ''");
  await q(`${PRIMARY}/postgres`, 'SELECT pg_reload_conf()');
  stopReplica();
  await q(`${PRIMARY}/postgres`, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  return {
    replication: mode === 'sync' ? 'synchronous (synchronous_standby_names)' : 'asynchronous (default)',
    'acknowledged writes': acked.size,
    'acknowledged while replication was cut': ackedDuringCut,
    'acknowledged but LOST after failover': lost,
    'promote took ms': promotedMs,
    'rows only on the old primary (diverged)': onlyOld,
  };
}

const rows = [];
try {
  rows.push(await run('async'));
  rows.push(await run('sync'));
} finally {
  heal();
  try { execSync('pg_ctlcluster 16 main start', { stdio: 'pipe' }); } catch { /* already running */ }
  try { await q(`${PRIMARY}/postgres`, "ALTER SYSTEM SET synchronous_standby_names = ''"); await q(`${PRIMARY}/postgres`, 'SELECT pg_reload_conf()'); } catch { /* best effort */ }
  stopReplica();
}
console.log('Primary crash after 2 s without replication; replica promoted; 4 writers');
console.table(rows);
process.exit(0);
