import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import {
  createEvent, createCommand, validateEnvelope, assertValidEnvelope, toOutboxMessage,
  createPgInbox, PROCESSED_MESSAGES_DDL,
} from '../src/index.js';

const UUID = '0192f1c4-8a2e-7b3c-9d10-5e6f7a8b9c0d';

describe('envelopes', () => {
  const event = () => createEvent({
    id: UUID, type: 'OrderCreated', occurredAt: '2026-10-07T10:00:00.000Z', producer: 'order-service',
    aggregateType: 'Order', aggregateId: 'ord_1', correlationId: 'corr-1', causationId: 'req-1',
    payload: { orderId: 'ord_1' },
  });

  it('builds a valid event and a matching outbox row', () => {
    expect(validateEnvelope(event())).toEqual({ valid: true, errors: [] });
    expect(toOutboxMessage(event(), { destination: 'ordering.order-events.v1', routingKey: 'ord_1' })).toMatchObject({
      id: UUID, kind: 'event', messageType: 'OrderCreated',
    });
  });

  it('omits undefined optional fields instead of writing nulls', () => {
    expect(event()).not.toHaveProperty('traceparent');
  });

  it('rejects malformed envelopes with readable errors', () => {
    const bad = { ...event(), eventId: 'not-a-uuid', eventType: 'orderCreated', extra: 1 };
    const { valid, errors } = validateEnvelope(bad);
    expect(valid).toBe(false);
    expect(errors.join(' ')).toMatch(/eventId must match format "uuid"/);
    expect(errors.join(' ')).toMatch(/eventType must match pattern/);
    expect(errors.join(' ')).toMatch(/must NOT have additional properties/);
    expect(() => assertValidEnvelope(bad)).toThrow(/invalid orderCreated envelope/);
  });

  it('validates commands against the command schema', () => {
    const cmd = createCommand({ id: UUID, type: 'ReserveInventory', correlationId: 'c', payload: { orderId: 'o' } });
    expect(validateEnvelope(cmd).valid).toBe(true);
    expect(toOutboxMessage(cmd, { destination: 'shopflow.commands', routingKey: 'inventory.reserve' }).kind).toBe('command');
  });
});

// ---- inbox on real PostgreSQL ----
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `messaging_test_${process.pid}`;
let admin;
let pool;

describe('PostgreSQL inbox (idempotent consumer)', () => {
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB}`);
    pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`) });
    await pool.query(PROCESSED_MESSAGES_DDL);
    await pool.query('CREATE TABLE charges (order_id TEXT)');
  });
  afterAll(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.end();
  });

  async function consume(inbox, message, { failAfterWork = false } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const outcome = await inbox.runOnce(client, message, (tx) => tx.query('INSERT INTO charges VALUES ($1)', [message.orderId]));
      if (failAfterWork) throw new Error('crash before COMMIT');
      await client.query('COMMIT');
      return outcome;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  const charges = async (orderId) => (await pool.query('SELECT count(*)::int AS n FROM charges WHERE order_id = $1', [orderId])).rows[0].n;

  it('processes a message once and skips the redelivery', async () => {
    const inbox = createPgInbox({ consumer: 'payment-worker' });
    const msg = { messageId: 'm-1', messageType: 'ProcessPayment', orderId: 'ord_1' };
    expect((await consume(inbox, msg)).duplicate).toBe(false);
    expect((await consume(inbox, msg)).duplicate).toBe(true);
    expect(await charges('ord_1')).toBe(1);
  });

  it('a crash before COMMIT rolls back BOTH the record and the side effect → redelivery works', async () => {
    const inbox = createPgInbox({ consumer: 'payment-worker' });
    const msg = { messageId: 'm-2', messageType: 'ProcessPayment', orderId: 'ord_2' };
    await expect(consume(inbox, msg, { failAfterWork: true })).rejects.toThrow('crash');
    expect(await charges('ord_2')).toBe(0);
    expect((await consume(inbox, msg)).duplicate).toBe(false);
    expect(await charges('ord_2')).toBe(1);
  });

  it('handles 10 concurrent deliveries of the same message exactly once', async () => {
    const inbox = createPgInbox({ consumer: 'payment-worker' });
    const msg = { messageId: 'm-3', messageType: 'ProcessPayment', orderId: 'ord_3' };
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => consume(inbox, msg)));
    expect(outcomes.filter((o) => !o.duplicate)).toHaveLength(1);
    expect(await charges('ord_3')).toBe(1);
  });

  it('scopes deduplication per consumer: two services may both process the same event', async () => {
    const msg = { messageId: 'm-4', messageType: 'OrderConfirmed', orderId: 'ord_4' };
    expect((await consume(createPgInbox({ consumer: 'reporting-worker' }), msg)).duplicate).toBe(false);
    expect((await consume(createPgInbox({ consumer: 'notification-worker' }), msg)).duplicate).toBe(false);
  });
});
