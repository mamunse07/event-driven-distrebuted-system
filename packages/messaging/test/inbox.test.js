// Part 10.8 — inbox behaviour under concurrency, and retention. Real PostgreSQL.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPgInbox, PROCESSED_MESSAGES_DDL, purgeProcessedMessages } from '../src/index.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `inbox_test_${process.pid}`;
let admin;
let pool;
const inbox = createPgInbox({ consumer: 'payment-service' });

async function tx(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await work(client);
    await client.query('COMMIT');
    return r;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB}`);
  pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 5 });
  await pool.query(PROCESSED_MESSAGES_DDL);
  await pool.query('CREATE TABLE effects (message_id TEXT)');
});
beforeEach(async () => { await pool.query('TRUNCATE processed_messages, effects'); });
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin.end();
});

describe('inbox under concurrency', () => {
  it('two deliveries of the same message processed AT THE SAME TIME → one effect', async () => {
    // e.g. consumer_timeout closed the channel while the first handler was still running,
    // and the broker redelivered to another replica.
    const msg = { messageId: 'm-1', messageType: 'ProcessPayment' };
    const work = (label) => tx((c) => inbox.runOnce(c, msg, async (t) => {
      await sleep(100);                                  // slow handler, holds the PK row lock
      await t.query('INSERT INTO effects VALUES ($1)', [label]);
      return label;
    }));
    const results = await Promise.all([work('first'), work('second')]);
    expect(results.filter((r) => r.duplicate)).toHaveLength(1);
    const { rows } = await pool.query('SELECT * FROM effects');
    expect(rows).toHaveLength(1);
  });

  it('a handler that fails rolls back its inbox row, so the retry runs the work', async () => {
    const msg = { messageId: 'm-2', messageType: 'ProcessPayment' };
    await expect(tx((c) => inbox.runOnce(c, msg, async () => { throw new Error('transient'); }))).rejects.toThrow();
    const second = await tx((c) => inbox.runOnce(c, msg, async (t) => { await t.query("INSERT INTO effects VALUES ('ok')"); return 'ok'; }));
    expect(second).toEqual({ duplicate: false, result: 'ok' });
  });
});

describe('inbox retention', () => {
  it('purges only rows of this consumer older than the cutoff, in batches', async () => {
    await pool.query(`INSERT INTO processed_messages (consumer, message_id, message_type, processed_at)
      SELECT 'payment-service', 'old-' || g, 'X', now() - interval '20 days' FROM generate_series(1, 25) g`);
    await pool.query(`INSERT INTO processed_messages (consumer, message_id, message_type)
      VALUES ('payment-service', 'fresh', 'X')`);
    await pool.query(`INSERT INTO processed_messages (consumer, message_id, message_type, processed_at)
      VALUES ('other-consumer', 'old-x', 'X', now() - interval '20 days')`);

    const deleted = await purgeProcessedMessages(pool, {
      consumer: 'payment-service', olderThan: new Date(Date.now() - 14 * 86_400_000), batchSize: 10,
    });
    expect(deleted).toBe(25);
    const { rows } = await pool.query('SELECT consumer, message_id FROM processed_messages ORDER BY 1, 2');
    expect(rows).toEqual([
      { consumer: 'other-consumer', message_id: 'old-x' },
      { consumer: 'payment-service', message_id: 'fresh' },
    ]);
  });
});
