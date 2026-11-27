#!/usr/bin/env node
/**
 * Stuck-saga report (Part 16.5): what is every running checkout saga waiting for, and how late?
 *   DATABASE_URL=postgresql://…/order_db node tools/sagas.js
 * In production the same query feeds a metric + alert (Part 29): overdue > 0 for 5 min → page.
 */
import pg from 'pg';
import { createSagaRepository } from '../services/order-service/src/adapters/persistence/saga.repository.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const now = new Date();
const rows = await createSagaRepository().summary(pool, now);
if (rows.length === 0) console.log('no running sagas');
else {
  console.table(rows.map((r) => ({
    awaiting: r.awaiting, sagas: r.sagas, overdue: r.overdue, 'max attempts': r.max_attempts,
    'oldest deadline': r.oldest_deadline.toISOString(),
  })));
  const { rows: stuck } = await pool.query(
    `SELECT order_id, awaiting, attempts, deadline_at FROM checkout_sagas
      WHERE awaiting IN ('INVENTORY_RELEASE', 'REFUND') AND attempts >= 5 ORDER BY deadline_at LIMIT 20`);
  for (const s of stuck) console.log(`✘ ${s.order_id}: ${s.awaiting} unanswered after ${s.attempts} re-sends — compensation stuck, investigate`);
}
await pool.end();
