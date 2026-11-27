#!/usr/bin/env node
/**
 * Part 26.4 / 26.7 lab — the outbox LEADER under network partitions (real PostgreSQL, real iptables).
 *
 * Two publishers (A, B) of one service share an outbox; 100 rows/s are written for 4 keys, each with a
 * per-key version. A "broker" records what arrives, in order. A is the leader, B the standby.
 *
 *   S1  the LOCK SESSION alone dies silently: PostgreSQL ends A's lock session (as a NAT or proxy idle
 *       timeout would), and the packets that would tell A are dropped. A's other connections work.
 *       Question: SAFETY — can two publishers run at once (split brain)?
 *   S2  A is cut off from PostgreSQL completely (every packet to/from 127.0.0.2:5432 dropped).
 *       Question: LIVENESS — how long until B takes over?
 *
 * Each scenario runs with the Part 17 publisher (lock session only holds the lock; server keepalive
 * default), the Part 26 publisher (batches run ON the lock session; tcp_keepalives 5 s + 3 × 1 s,
 * tcp_user_timeout 8 s) and the Part 27 default (a transaction-scoped lock per batch, same timeouts via
 * SET LOCAL). In transaction mode "leader" means "won the last batch"; B "takes over" when it wins one.
 *
 * Needs root (iptables) and PostgreSQL listening on 127.0.0.2 as well:
 *   ALTER SYSTEM SET listen_addresses = 'localhost,127.0.0.2';  -- then restart PostgreSQL
 *   sudo ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-26/leader-partition-lab.js
 * Every iptables rule is removed in `finally`, whatever happens.
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOutboxPublisher, OUTBOX_PUBLISHER_DDL } from '@shopflow/messaging';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `leader_lab_${process.pid}`;
const urlFor = (host) => ADMIN_URL.replace('@localhost:', `@${host}:`).replace(/\/[^/]*$/, `/${DB}`);
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

const rules = [];
const iptables = (...args) => execFileSync('iptables', args, { stdio: 'pipe' });
function drop(spec) { iptables('-I', 'INPUT', ...spec, '-j', 'DROP'); rules.push(spec); }
function healAll() { while (rules.length) { const spec = rules.pop(); try { iptables('-D', 'INPUT', ...spec, '-j', 'DROP'); } catch { /* already gone */ } } }
process.on('exit', healAll);

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const db = new pg.Pool({ connectionString: urlFor('127.0.0.1'), max: 4 });
db.on('error', () => {});
await db.query(`CREATE TABLE outbox (id UUID PRIMARY KEY, kind TEXT NOT NULL, destination TEXT NOT NULL, routing_key TEXT NOT NULL,
  message_type TEXT NOT NULL, envelope JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ)`);
await db.query(OUTBOX_PUBLISHER_DDL);

async function scenario({ name, partition, mode }) {
  await db.query('TRUNCATE outbox');
  const received = [];                                    // { by, key, version, id, at }
  const transport = (by) => ({
    event: async (rows) => {
      await sleep(5);                                     // a broker round trip
      const at = performance.now();
      for (const r of rows) received.push({ by, key: r.routing_key, version: r.envelope.version, id: r.id, at });
    },
  });
  const options = mode === 'part27' ? {} : mode === 'part26' ? { leadership: 'session' } : { leadership: 'session', fenced: false, lockSessionKeepalive: null };
  // A reaches PostgreSQL through 127.0.0.2 (so S2 can cut exactly A off); B through 127.0.0.1
  const poolA = new pg.Pool({ connectionString: urlFor('127.0.0.2'), max: 3, application_name: 'publisher-A' });
  const poolB = new pg.Pool({ connectionString: urlFor('127.0.0.1'), max: 3, application_name: 'publisher-B' });
  poolA.on('error', () => {}); poolB.on('error', () => {});
  const common = { service: 'lab', logger: quiet, batchSize: 20, pollIntervalMs: 50, leaderRetryMs: 500, ...options };
  const A = createOutboxPublisher({ pool: poolA, transports: transport('A'), ...common });
  const B = createOutboxPublisher({ pool: poolB, transports: transport('B'), ...common });

  // writer: 100 rows/s, 4 keys, per-key versions
  const versions = { k0: 0, k1: 0, k2: 0, k3: 0 };
  let writing = true;
  const writer = (async () => {
    for (let n = 0; writing; n += 1) {
      const key = `k${n % 4}`;
      versions[key] += 1;
      await db.query(`INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope) VALUES ($1, 'event', 'lab.events', $2, 'Lab', $3)`,
        [randomUUID(), key, { key, version: versions[key] }]);
      await sleep(10);
    }
  })();

  await A.start();
  for (let i = 0; i < 100 && !A.stats.leader; i += 1) await sleep(20);
  await B.start();
  await sleep(1_500);                                     // steady state: A publishes, B waits

  const faultAt = performance.now();
  if (partition === 'lock-session') {
    // the session holding the lock right now (in transaction mode a lock exists only during a batch: wait for one)
    let lock;
    for (let i = 0; i < 200 && !lock; i += 1) {
      ({ rows: [lock] } = await db.query(`SELECT a.pid, a.client_port FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE l.locktype = 'advisory' AND l.granted AND a.datname = $1 AND a.application_name = 'publisher-A'`, [DB]));
      if (!lock) await sleep(5);
    }
    drop(['-p', 'tcp', '--sport', String(lock.client_port), '--dport', '5432']);
    drop(['-p', 'tcp', '--sport', '5432', '--dport', String(lock.client_port)]);
    await db.query('SELECT pg_terminate_backend($1)', [lock.pid]);   // the server ends the session; A is never told
  } else {
    drop(['-p', 'tcp', '-d', '127.0.0.2', '--dport', '5432']);
    drop(['-p', 'tcp', '-s', '127.0.0.2', '--sport', '5432']);
  }

  let takeoverMs = null;
  const limit = partition === 'lock-session' ? 6_000 : 20_000;
  while (performance.now() - faultAt < limit) {
    if (takeoverMs === null && B.stats.leader) takeoverMs = Math.round(performance.now() - faultAt);
    if (takeoverMs !== null && performance.now() - faultAt > takeoverMs + 4_000) break;   // 4 s of life after takeover
    await sleep(20);
  }
  const { rows: [backlog] } = await db.query(`SELECT count(*)::int AS pending, coalesce(extract(epoch FROM now() - min(created_at)) * 1000, 0)::int AS oldest
    FROM outbox WHERE published_at IS NULL`);

  const aStillLeader = A.stats.leader;                   // before healing: what A believes during the partition
  writing = false;
  await writer;
  healAll();
  await Promise.race([Promise.all([A.stop(), B.stop()]), sleep(8_000)]);
  await Promise.race([Promise.all([poolA.end(), poolB.end()]), sleep(2_000)]);

  // analysis: what the broker saw
  const takeoverAt = takeoverMs === null ? Infinity : faultAt + takeoverMs;
  const ids = new Map();
  for (const r of received) ids.set(r.id, (ids.get(r.id) ?? 0) + 1);
  const lastSeen = {};
  let outOfOrder = 0;
  for (const r of received) {
    if ((lastSeen[r.key] ?? 0) > r.version) outOfOrder += 1;
    lastSeen[r.key] = Math.max(lastSeen[r.key] ?? 0, r.version);
  }
  return {
    scenario: name,
    publisher: { part17: 'Part 17', part26: 'Part 26 (session, fenced + keepalive)', part27: 'Part 27 (transaction-scoped)' }[mode],
    'B leader after ms': takeoverMs ?? `> ${limit} (not taken over)`,
    'A published after takeover': received.filter((r) => r.by === 'A' && r.at > takeoverAt).length,
    'A still thinks it leads': aStillLeader,
    'B published': received.filter((r) => r.by === 'B').length,
    'out-of-order per key': outOfOrder,
    duplicates: [...ids.values()].filter((n) => n > 1).length,
    'backlog at end': backlog.pending,
    'oldest pending ms': backlog.oldest,
  };
}

const rows = [];
try {
  for (const mode of ['part17', 'part26', 'part27']) {
    for (const [name, partition] of [['S1 lock session silently lost', 'lock-session'], ['S2 leader cut off from PostgreSQL', 'full']]) {
      rows.push(await scenario({ name, partition, mode }));
      console.error(JSON.stringify(rows.at(-1)));            // progress on stderr
    }
  }
} finally {
  healAll();
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.end();
}
console.log('Outbox leader under partitions — 100 rows/s, 4 keys; A = leader, B = standby (leaderRetryMs 500)');
console.table(rows);
process.exit(0);
