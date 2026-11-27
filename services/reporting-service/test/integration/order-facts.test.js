// Projection on REAL PostgreSQL; the Kafka part runs only with KAFKA_BROKERS (kfake or real Kafka).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from '@shopflow/postgres';
import { createEvent, createKafka, createEventProducer, createEventConsumer, consumerLag, resetGroupOffsets } from '@shopflow/messaging';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { makeOrderFactsProjection, dailySales } from '../../src/application/order-facts-projection.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `reporting_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const BROKERS = process.env.KAFKA_BROKERS?.split(',');
const silent = { info() {}, warn() {}, error() {}, debug() {} };

let admin;
let pool;
let apply;
let offset = 0;

const ev = (type, orderId, payload, occurredAt) => createEvent({
  id: randomUUID(), type, occurredAt, producer: 'order-service', correlationId: `corr-${orderId}`,
  aggregateType: 'Order', aggregateId: orderId, payload: { orderId, customerId: 'cus_1', ...payload },
});
const created = (id, total, at = '2026-10-07T09:00:00.000Z') => ev('OrderCreated', id, { currency: 'EUR', totalAmount: total, lines: [{}, {}] }, at);
const confirmed = (id, total, at = '2026-10-07T09:05:00.000Z') => ev('OrderConfirmed', id, { currency: 'EUR', totalAmount: total, paymentId: `pay_${id}` }, at);
const cancelled = (id, at = '2026-10-07T09:20:00.000Z') => ev('OrderCancelled', id, { reason: 'PAYMENT_FAILED' }, at);
const feed = async (...events) => { for (const e of events) await apply(e, { partition: 0, offset: String(offset++) }); };
const snapshot = async () => (await pool.query(
  'SELECT order_id, total_amount, confirmed_at IS NOT NULL AS confirmed, cancelled_at IS NOT NULL AS cancelled FROM order_facts ORDER BY order_id')).rows;

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  pool = createPool({ connectionString: DATABASE_URL, max: 5, applicationName: 'reporting-test' });
  apply = makeOrderFactsProjection({ pool });
});
beforeEach(async () => { await pool.query('TRUNCATE order_facts'); });
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

describe('order facts projection', () => {
  it('counts revenue of confirmed, not cancelled, orders by confirmation day', async () => {
    await feed(created('o1', 1000), confirmed('o1', 1000), created('o2', 500), cancelled('o2'), created('o3', 700));
    expect(await dailySales(pool, { from: '2026-10-01', to: '2026-10-31' }))
      .toEqual([{ day: '2026-10-07', currency: 'EUR', orders: 1, revenueMinor: 1000 }]);
  });

  it('is idempotent: every event applied twice gives the same table', async () => {
    const events = [created('o1', 1000), confirmed('o1', 1000), created('o2', 500)];
    await feed(...events);
    const once = await snapshot();
    await feed(...events);
    expect(await snapshot()).toEqual(once);
  });

  it('converges even when OrderConfirmed arrives before OrderCreated', async () => {
    await feed(confirmed('o9', 900), created('o9', 900));
    expect(await snapshot()).toEqual([{ order_id: 'o9', total_amount: 900, confirmed: true, cancelled: false }]);
    const { rows } = await pool.query('SELECT line_count, created_at IS NOT NULL AS has_created FROM order_facts');
    expect(rows[0]).toEqual({ line_count: 2, has_created: true });
  });
});

describe('OrderConfirmed v2 (Part 14.3)', () => {
  it('a v2 event (Money value object) and a v1 event give the same row', async () => {
    const v2 = createEvent({
      id: randomUUID(), type: 'OrderConfirmed', version: 2, occurredAt: '2026-10-07T09:05:00.000Z', producer: 'order-service',
      correlationId: 'c', aggregateType: 'Order', aggregateId: 'o_v2',
      payload: { orderId: 'o_v2', customerId: 'cus_1', paymentId: 'pay_o_v2', total: { amountMinor: 1000, currency: 'EUR' } },
    });
    await feed(created('o_v1', 1000), confirmed('o_v1', 1000), created('o_v2', 1000), v2);
    const rows = await snapshot();
    expect(rows.map(({ order_id: _, ...r }) => r)).toEqual([
      { total_amount: 1000, confirmed: true, cancelled: false },
      { total_amount: 1000, confirmed: true, cancelled: false },
    ]);
  });
});

describe.skipIf(!BROKERS)('through Kafka (needs KAFKA_BROKERS)', { timeout: 90_000 }, () => {
  it('consumes the topic, and a full REPLAY from offset 0 leaves the table unchanged', async () => {
    const kafka = createKafka({ brokers: BROKERS, clientId: 'reporting-test', logger: silent });
    const kadmin = kafka.admin();
    await kadmin.connect();
    const topic = `test.order-events-${randomUUID().slice(0, 8)}.v1`;
    await kadmin.createTopics({ topics: [{ topic, numPartitions: 12, replicationFactor: BROKERS.length >= 3 ? 3 : 1 }] });
    const producer = createEventProducer({ kafka, logger: silent });
    await producer.start();
    const orders = Array.from({ length: 30 }, (_, i) => `ord_${i}`);
    await producer.send(orders.flatMap((id, i) => [
      { topic, key: id, envelope: created(id, 100 * (i + 1)) },
      ...(i % 3 === 0 ? [{ topic, key: id, envelope: cancelled(id) }] : [{ topic, key: id, envelope: confirmed(id, 100 * (i + 1)) }]),
    ]));

    const run = async (groupId) => {
      let handled = 0;
      const c = createEventConsumer({
        kafka, groupId, topics: [topic], logger: silent, concurrency: 4,
        handle: async (e, m) => { handled += 1; return apply(e, m); },
      });
      await c.start();
      const start = Date.now();
      while ((await consumerLag(kadmin, { groupId, topics: [topic] })).total > 0) {
        if (Date.now() - start > 30_000) throw new Error('lag never reached 0');
        await sleep(100);
      }
      await c.stop();
      return handled;
    };

    expect(await run('reporting.order-facts.v1')).toBe(60);
    const first = await snapshot();
    const sales1 = await dailySales(pool, { from: '2026-10-07', to: '2026-10-07' });
    expect(first).toHaveLength(30);
    expect(sales1[0].orders).toBe(20);                               // 10 of 30 cancelled

    // Replay: reset the SAME group to the beginning — every event is applied a second time.
    await resetGroupOffsets(kafka, kadmin, { groupId: 'reporting.order-facts.v1', topic, to: 'earliest' });
    expect(await run('reporting.order-facts.v1')).toBe(60);          // really re-read all 60 records
    expect(await snapshot()).toEqual(first);
    expect(await dailySales(pool, { from: '2026-10-07', to: '2026-10-07' })).toEqual(sales1);

    // Rebuild: empty table + NEW group (projection v2) → identical result from the log alone.
    await pool.query('TRUNCATE order_facts');
    expect(await run('reporting.order-facts.v2')).toBe(60);
    expect(await snapshot()).toEqual(first);

    await producer.stop();
    await kadmin.disconnect();
  });
});
