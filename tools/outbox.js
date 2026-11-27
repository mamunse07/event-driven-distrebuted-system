#!/usr/bin/env node
/**
 * Outbox runbook tool (Part 17.6) — one service database at a time.
 *   DATABASE_URL=…/order_db node tools/outbox.js                 # backlog + parked messages
 *   DATABASE_URL=…/order_db node tools/outbox.js --requeue <id>  # after fixing the cause
 * Who is the active publisher: the session holding advisory lock hashtext('outbox:<service>').
 */
import pg from 'pg';
import { outboxBacklog, requeueParkedOutbox } from '@shopflow/messaging';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const i = process.argv.indexOf('--requeue');
if (i > 0) {
  const ids = process.argv.slice(i + 1);
  console.log(`requeued ${await requeueParkedOutbox(pool, ids)} of ${ids.length}`);
} else {
  const b = await outboxBacklog(pool);
  console.log(`pending ${b.pending} · oldest pending ${b.oldestPendingMs} ms · parked ${b.parked}`);
  const { rows } = await pool.query(
    `SELECT id, seq, message_type, routing_key, attempts, failed_at, last_error FROM outbox
      WHERE failed_at IS NOT NULL ORDER BY seq LIMIT 50`);
  for (const r of rows) console.log(`✘ parked seq ${r.seq} ${r.message_type} key=${r.routing_key} attempts=${r.attempts} — ${r.last_error}\n    requeue: --requeue ${r.id}`);
  const { rows: leader } = await pool.query(
    `SELECT a.application_name, a.client_addr, a.backend_start FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.granted`);
  for (const l of leader) console.log(`leader session: ${l.application_name || '(no name)'} since ${l.backend_start.toISOString()}`);
}
await pool.end();
