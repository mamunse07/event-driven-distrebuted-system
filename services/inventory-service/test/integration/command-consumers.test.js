// RabbitMQ (in-process emulator) → consumer adapter → command handlers → REAL PostgreSQL.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as fake from '@onify/fake-amqplib';
import { createRabbitConnection, createPublisher, createCommand, createRetryPolicy } from '@shopflow/messaging';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createInventoryCommandConsumers } from '../../src/adapters/messaging/command-consumers.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `inventory_amqp_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };

let admin;
let c;
let rabbit;
let consumers;
let publisher;
let inspect;
let failAfterCommit = 0;

const send = (type, routingKey, payload, id = randomUUID()) => publisher.publish({
  exchange: 'shopflow.commands', routingKey,
  envelope: createCommand({ id, type, sentAt: new Date().toISOString(), sender: 'order-service', correlationId: `corr-${id}`, payload }),
});
const depth = async (q) => (await inspect.checkQueue(q)).messageCount;
const level = (sku) => c.useCases.getStockLevel(sku);
// The emulator expires TTL'd messages lazily (only when the queue is touched) — poke the wait queues.
const touchWaitQueues = async () => {
  for (const q of ['reserve', 'release', 'commit']) {
    for (let n = 1; n <= 3; n += 1) await inspect?.checkQueue(`inventory-service.${q}.retry.${n}`).catch(() => {});
  }
};
async function waitFor(predicate, timeoutMs = 3_000) {
  const start = Date.now();
  while ((await touchWaitQueues(), !(await predicate()))) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(10);
  }
}
const idle = () => waitFor(() => consumers.every((x) => x.inFlight === 0));

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: 'i', JWT_AUDIENCE: 'a', JWKS_URL: 'http://unused.local/jwks',
    RABBITMQ_URL: 'amqp://localhost/shopflow',
  });
  c = buildContainer(config, { logger: silent, jwks: {} });
});

beforeEach(async () => {
  fake.resetMock();
  failAfterCommit = 0;
  await c.pool.query('TRUNCATE outbox, processed_messages, stock_movements, reservations, stock_items');
  await c.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_1', variants: [{ sku: 'MUG-BLUE' }] } });
  await c.useCases.adjustStock({ sku: 'MUG-BLUE', delta: 5, reason: 'RECEIVED', actor: 'ops', context: { requestId: 'r', correlationId: 'c' } });

  rabbit = createRabbitConnection({ url: 'amqp://localhost/shopflow', connect: fake.connect, name: 'inv-test', logger: silent });
  // Wrapper so a test can inject "the work committed, then the process lost its connection".
  const handlers = {
    ...c.commandHandlers,
    reserveInventory: async (cmd) => {
      const result = await c.commandHandlers.reserveInventory(cmd);
      if (failAfterCommit > 0) { failAfterCommit -= 1; throw new Error('Connection terminated unexpectedly'); }
      return result;
    },
  };
  consumers = createInventoryCommandConsumers({
    rabbit, commandHandlers: handlers, logger: silent, prefetch: 5,
    retryOverride: createRetryPolicy({ delaysMs: [20, 20, 20] }),
  });
  publisher = createPublisher({ rabbit, logger: silent });
  await rabbit.start();
  inspect = await (await fake.connect('amqp://localhost/shopflow')).createChannel();
});

afterEach(async () => {
  for (const consumer of consumers) await consumer.stop();
  await rabbit.stop();
});

afterAll(async () => {
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

describe('inventory command consumers', () => {
  it('ReserveInventory over AMQP reserves stock and writes the reply event to the outbox', async () => {
    await send('ReserveInventory', 'inventory.reserve', { orderId: 'ord_1', lines: [{ sku: 'MUG-BLUE', quantity: 2 }] });
    await waitFor(async () => (await level('MUG-BLUE')).reserved === 2);
    await idle();
    const { rows } = await c.pool.query(`SELECT message_type FROM outbox WHERE message_type = 'InventoryReserved'`);
    expect(rows).toHaveLength(1);
    expect(await depth('inventory-service.reserve')).toBe(0);
  });

  it('the same message delivered twice changes stock once (inbox)', async () => {
    const id = randomUUID();
    const payload = { orderId: 'ord_2', lines: [{ sku: 'MUG-BLUE', quantity: 1 }] };
    await send('ReserveInventory', 'inventory.reserve', payload, id);
    await send('ReserveInventory', 'inventory.reserve', payload, id); // publisher retry after a lost confirm
    await waitFor(async () => (await c.pool.query('SELECT 1 FROM processed_messages')).rowCount === 1);
    await idle();
    expect(await level('MUG-BLUE')).toMatchObject({ reserved: 1, available: 4 });
    const { rows } = await c.pool.query(`SELECT 1 FROM outbox WHERE message_type = 'InventoryReserved'`);
    expect(rows).toHaveLength(1);
  });

  it('release after reserve frees the stock', async () => {
    await send('ReserveInventory', 'inventory.reserve', { orderId: 'ord_3', lines: [{ sku: 'MUG-BLUE', quantity: 3 }] });
    await waitFor(async () => (await level('MUG-BLUE')).reserved === 3);
    await send('ReleaseInventory', 'inventory.release', { orderId: 'ord_3', skus: ['MUG-BLUE'] });
    await waitFor(async () => (await level('MUG-BLUE')).reserved === 0);
  });

  it('invalid payload and business rejection go to the DLQ, stock untouched', async () => {
    await send('ReserveInventory', 'inventory.reserve', { orderId: 'ord_4', lines: [{ sku: 'MUG-BLUE', quantity: -1 }] });
    await send('CommitReservation', 'inventory.commit', { orderId: 'ord_never_reserved', skus: ['NO-SUCH-SKU'] });
    await waitFor(async () => (await depth('inventory-service.reserve.dlq')) === 1 && (await depth('inventory-service.commit.dlq')) === 1);
    expect(await level('MUG-BLUE')).toMatchObject({ onHand: 5, reserved: 0 });
  });

  it('crash AFTER commit, before ack → delayed retry → inbox says duplicate → stock changed once', async () => {
    failAfterCommit = 1;
    await send('ReserveInventory', 'inventory.reserve', { orderId: 'ord_5', lines: [{ sku: 'MUG-BLUE', quantity: 2 }] });
    await waitFor(async () => failAfterCommit === 0 && (await depth('inventory-service.reserve')) === 0
      && (await depth('inventory-service.reserve.retry.1')) === 0 && consumers.every((x) => x.inFlight === 0));
    await sleep(50);
    expect(await level('MUG-BLUE')).toMatchObject({ reserved: 2, available: 3 });
    const { rows } = await c.pool.query(`SELECT 1 FROM outbox WHERE message_type = 'InventoryReserved'`);
    expect(rows).toHaveLength(1);
    expect(await depth('inventory-service.reserve.dlq')).toBe(0);
  });
});
