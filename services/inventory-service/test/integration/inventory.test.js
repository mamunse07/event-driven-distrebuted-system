import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import request from 'supertest';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { createHttpApp } from '../../src/adapters/http/app.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../support/test-auth.js';
import { assertValidEnvelope } from '@shopflow/messaging';
import { assertEnvelopeMatchesContract } from '@shopflow/contracts';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `inventory_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };

let admin;
let c;
let app;
let auth;
let seq = 0;

const command = (messageType, payload) => ({
  messageId: `00000000-0000-7000-8000-${String(++seq).padStart(12, '0')}`,
  messageType, messageVersion: 1, correlationId: `corr-${seq}`, payload,
});
/** Same intent, NEW message (e.g. the saga re-sends after a timeout). */
const resend = (cmd) => command(cmd.messageType, cmd.payload);
const productCreated = (productId, skus) => ({ payload: { productId, variants: skus.map((sku) => ({ sku })) } });
const level = async (sku) => c.useCases.getStockLevel(sku);
const outbox = async () => (await c.pool.query('SELECT message_type, routing_key, envelope FROM outbox ORDER BY id')).rows;
const adjust = (sku, delta) => c.useCases.adjustStock({
  sku, delta, reason: 'RECEIVED', actor: 'ops_1', context: { requestId: 'r', correlationId: 'c' },
});

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  auth = await createTestAuth();
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE,
    JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0',
  });
  c = buildContainer(config, { logger: silent, jwks: auth.jwks });
  app = createHttpApp(c);
});

beforeEach(async () => {
  await c.pool.query('TRUNCATE outbox, processed_messages, stock_movements, reservations, stock_items');
  await c.catalogEventHandlers.ProductCreated(productCreated('prd_1', ['TSHIRT-RED-M', 'MUG-BLUE', 'POSTER-LTD']));
  await adjust('TSHIRT-RED-M', 10);
  await adjust('MUG-BLUE', 5);
  await adjust('POSTER-LTD', 3);
  await c.pool.query('TRUNCATE outbox');
});

afterAll(async () => {
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

describe('catalog events → replicated stock rows', () => {
  it('creates stock items with on_hand 0 and is idempotent', async () => {
    await c.catalogEventHandlers.ProductCreated(productCreated('prd_2', ['NEW-SKU']));
    await c.catalogEventHandlers.ProductUpdated(productCreated('prd_2', ['NEW-SKU', 'NEW-SKU-2']));
    expect(await level('NEW-SKU')).toMatchObject({ productId: 'prd_2', onHand: 0, available: 0 });
    expect(await level('NEW-SKU-2')).toMatchObject({ onHand: 0 });
  });
});

describe('ReserveInventory', () => {
  it('reserves all lines, writes InventoryReserved + StockLevelChanged to the outbox', async () => {
    const result = await c.commandHandlers.reserveInventory(command('ReserveInventory', {
      orderId: 'ord_1', lines: [{ sku: 'TSHIRT-RED-M', quantity: 2 }, { sku: 'MUG-BLUE', quantity: 1 }],
    }));
    expect(result.type).toBe('InventoryReserved');
    expect(await level('TSHIRT-RED-M')).toMatchObject({ onHand: 10, reserved: 2, available: 8 });
    const rows = await outbox();
    // UUIDv7 ids are time-ordered, so ORDER BY id = insertion order
    expect(rows.map((r) => [r.message_type, r.routing_key])).toEqual([
      ['InventoryReserved', 'ord_1'],             // partition key = orderId
      ['StockLevelChanged', 'TSHIRT-RED-M'],      // partition key = sku
      ['StockLevelChanged', 'MUG-BLUE'],
    ]);
    const stockEvent = rows.find((r) => r.routing_key === 'TSHIRT-RED-M').envelope;
    expect(stockEvent.payload).toMatchObject({ sku: 'TSHIRT-RED-M', productId: 'prd_1', available: 8 });
    expect(stockEvent.causationId).toMatch(/^00000000/); // caused by the command
    rows.forEach((r) => assertValidEnvelope(r.envelope)); // shared-kernel contract
  });

  it('is all-or-nothing across SKUs', async () => {
    const result = await c.commandHandlers.reserveInventory(command('ReserveInventory', {
      orderId: 'ord_2', lines: [{ sku: 'TSHIRT-RED-M', quantity: 1 }, { sku: 'POSTER-LTD', quantity: 4 }],
    }));
    expect(result).toMatchObject({ type: 'InventoryReservationFailed', payload: { reason: 'INSUFFICIENT_STOCK' } });
    expect(await level('TSHIRT-RED-M')).toMatchObject({ reserved: 0 });
    expect((await outbox()).map((r) => r.message_type)).toEqual(['InventoryReservationFailed']);
  });

  it('skips a REDELIVERED command entirely (inbox): no stock change, no new events', async () => {
    const cmd = command('ReserveInventory', { orderId: 'ord_3', lines: [{ sku: 'MUG-BLUE', quantity: 2 }] });
    await c.commandHandlers.reserveInventory(cmd);
    const before = await level('MUG-BLUE');
    const eventsBefore = (await outbox()).length;
    expect(await c.commandHandlers.reserveInventory(cmd)).toEqual({ duplicate: true });
    expect(await level('MUG-BLUE')).toEqual(before);
    expect((await outbox()).length).toBe(eventsBefore);
  });

  it('answers a RE-SENT command (new messageId) again, without touching stock (domain idempotency)', async () => {
    const cmd = command('ReserveInventory', { orderId: 'ord_3b', lines: [{ sku: 'MUG-BLUE', quantity: 2 }] });
    await c.commandHandlers.reserveInventory(cmd);
    const before = await level('MUG-BLUE');
    const again = await c.commandHandlers.reserveInventory(resend(cmd));
    expect(again.type).toBe('InventoryReserved');            // the saga gets its reply
    expect(await level('MUG-BLUE')).toEqual(before);         // stock and version unchanged
    const replies = (await outbox()).filter((r) => r.message_type === 'InventoryReserved');
    expect(replies).toHaveLength(2);                          // one per command
  });

  it('processes 5 concurrent deliveries of the same command exactly once', async () => {
    const cmd = command('ReserveInventory', { orderId: 'ord_3c', lines: [{ sku: 'TSHIRT-RED-M', quantity: 1 }] });
    const results = await Promise.all(Array.from({ length: 5 }, () => c.commandHandlers.reserveInventory(cmd)));
    expect(results.filter((r) => r.duplicate)).toHaveLength(4);
    expect(await level('TSHIRT-RED-M')).toMatchObject({ reserved: 1 });
  });

  it('never oversells under 10 concurrent orders for 3 posters', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      c.commandHandlers.reserveInventory(command('ReserveInventory', {
        orderId: `ord_c${i}`, lines: [{ sku: 'POSTER-LTD', quantity: 1 }],
      }))));
    expect(results.filter((r) => r.type === 'InventoryReserved')).toHaveLength(3);
    expect(await level('POSTER-LTD')).toMatchObject({ onHand: 3, reserved: 3, available: 0 });
  });
});

describe('ReleaseInventory and CommitReservation', () => {
  it('releases idempotently', async () => {
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_4', lines: [{ sku: 'MUG-BLUE', quantity: 2 }] }));
    const release = command('ReleaseInventory', { orderId: 'ord_4', skus: ['MUG-BLUE'] });
    await c.commandHandlers.releaseInventory(release);
    expect(await c.commandHandlers.releaseInventory(release)).toEqual({ duplicate: true });
    await c.commandHandlers.releaseInventory(resend(release));   // new message, nothing left to release
    expect(await level('MUG-BLUE')).toMatchObject({ onHand: 5, reserved: 0, available: 5 });
  });

  it('commits once: on_hand drops, a SALE movement is recorded; redelivery and re-send are no-ops', async () => {
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_5', lines: [{ sku: 'TSHIRT-RED-M', quantity: 3 }] }));
    const commit = command('CommitReservation', { orderId: 'ord_5', skus: ['TSHIRT-RED-M'] });
    expect(await c.commandHandlers.commitReservation(commit)).toEqual({ committed: 1 });
    expect(await c.commandHandlers.commitReservation(commit)).toEqual({ duplicate: true });      // inbox
    expect(await c.commandHandlers.commitReservation(resend(commit))).toEqual({ committed: 0 }); // SALE index
    expect(await level('TSHIRT-RED-M')).toMatchObject({ onHand: 7, reserved: 0, available: 7 });
    const { rows } = await c.pool.query("SELECT delta, reason, order_id FROM stock_movements WHERE reason = 'SALE'");
    expect(rows).toEqual([{ delta: -3, reason: 'SALE', order_id: 'ord_5' }]);
  });

  // Part 38.1: the RabbitMQ outage lab saw Reserve → Commit → Reserve (the saga's timeout re-send, late)
  it('a ReserveInventory re-sent after the commit reserves nothing again (no phantom reservation)', async () => {
    const reserve = command('ReserveInventory', { orderId: 'ord_6', lines: [{ sku: 'MUG-BLUE', quantity: 1 }] });
    await c.commandHandlers.reserveInventory(reserve);
    await c.commandHandlers.commitReservation(command('CommitReservation', { orderId: 'ord_6', skus: ['MUG-BLUE'] }));
    const before = await level('MUG-BLUE');
    expect(await c.commandHandlers.reserveInventory(resend(reserve))).toEqual({ type: 'AlreadyCommitted', orderId: 'ord_6', skus: ['MUG-BLUE'] });
    expect(await level('MUG-BLUE')).toEqual(before);
    const { rows } = await c.pool.query("SELECT count(*)::int AS n FROM reservations WHERE order_id = 'ord_6'");
    expect(rows[0].n).toBe(0);
  });
});

describe('ops API', () => {
  const as = async (roles) => `Bearer ${await auth.token({ sub: 'ops_1', roles })}`;

  it('forbids customers', async () => {
    const res = await request(app).get('/admin/inventory/MUG-BLUE').set('authorization', await as(['customer']));
    expect(res.status).toBe(403);
  });

  it('adjusts stock with an audit trail and a versioned StockLevelChanged', async () => {
    const res = await request(app).post('/admin/inventory/MUG-BLUE/adjustments')
      .set('authorization', await as(['ops'])).send({ delta: 20, reason: 'RECEIVED', note: 'delivery #42' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ sku: 'MUG-BLUE', onHand: 25, available: 25 });
    const [event] = await outbox();
    expect(event.envelope.payload.stockVersion).toBe(res.body.version);
  });

  it('refuses to drop on_hand below what is reserved (409)', async () => {
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_6', lines: [{ sku: 'POSTER-LTD', quantity: 3 }] }));
    const res = await request(app).post('/admin/inventory/POSTER-LTD/adjustments')
      .set('authorization', await as(['ops'])).send({ delta: -1, reason: 'DAMAGED' });
    expect(res.status).toBe(409);
    expect(res.body.title).toBe('ADJUSTMENT_BELOW_RESERVED');
  });

  it('does not let anyone record a SALE by hand', async () => {
    const res = await request(app).post('/admin/inventory/MUG-BLUE/adjustments')
      .set('authorization', await as(['admin'])).send({ delta: -1, reason: 'SALE' });
    expect(res.status).toBe(400);
  });
});

describe('producer contract (Part 14)', () => {
  it('every event inventory-service writes to its outbox matches its contract strictly', async () => {
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_c1', lines: [{ sku: 'MUG-BLUE', quantity: 1 }] }));
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_c2', lines: [{ sku: 'POSTER-LTD', quantity: 99 }] }));
    await c.commandHandlers.commitReservation(command('CommitReservation', { orderId: 'ord_c1', skus: ['MUG-BLUE'] }));
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_c3', lines: [{ sku: 'TSHIRT-RED-M', quantity: 1 }] }));
    await c.commandHandlers.releaseInventory(command('ReleaseInventory', { orderId: 'ord_c3', skus: ['TSHIRT-RED-M'] }));
    await adjust('MUG-BLUE', 3);
    const rows = await outbox();
    const types = new Set(rows.map((r) => r.message_type));
    expect([...types].sort()).toEqual(['InventoryReleased', 'InventoryReservationFailed', 'InventoryReserved', 'StockLevelChanged']);
    for (const row of rows) expect(() => assertEnvelopeMatchesContract(row.envelope), row.message_type).not.toThrow();
  });
});

describe('reservation TTL sweeper (Part 16.5)', () => {
  const reserve = (orderId, quantity = 2) => c.commandHandlers.reserveInventory(
    command('ReserveInventory', { orderId, lines: [{ sku: 'MUG-BLUE', quantity }] }));
  const expire = (orderId) => c.pool.query("UPDATE reservations SET expires_at = now() - interval '1 second' WHERE order_id = $1", [orderId]);

  it('releases an expired reservation once and tells the saga why', async () => {
    await reserve('ord_ttl');
    expect(await c.sweepExpiredReservations()).toBe(0);                     // not expired yet
    await expire('ord_ttl');
    await c.pool.query('TRUNCATE outbox');
    expect(await c.sweepExpiredReservations()).toBe(1);
    expect(await level('MUG-BLUE')).toMatchObject({ onHand: 5, reserved: 0, available: 5 });
    const released = (await outbox()).find((r) => r.message_type === 'InventoryReleased').envelope;
    expect(released.payload).toEqual({ orderId: 'ord_ttl', skus: ['MUG-BLUE'], reason: 'RESERVATION_EXPIRED' });
    expect(() => assertEnvelopeMatchesContract(released)).not.toThrow();    // optional field added in Part 16
    expect(await c.sweepExpiredReservations()).toBe(0);
  });

  it('commit first → the sweeper finds nothing; sweep first → commit is refused (TTL too short = incident)', async () => {
    await reserve('ord_won');
    await expire('ord_won');
    await c.commandHandlers.commitReservation(command('CommitReservation', { orderId: 'ord_won', skus: ['MUG-BLUE'] }));
    expect(await c.sweepExpiredReservations()).toBe(0);
    expect(await level('MUG-BLUE')).toMatchObject({ onHand: 3, reserved: 0 });

    await reserve('ord_lost', 1);
    await expire('ord_lost');
    await c.sweepExpiredReservations();
    await expect(c.commandHandlers.commitReservation(command('CommitReservation', { orderId: 'ord_lost', skus: ['MUG-BLUE'] })))
      .rejects.toThrow(/no reservation for order ord_lost/);
  });

  it('two replicas sweeping at once release each reservation exactly once', async () => {
    for (const id of ['ord_a', 'ord_b']) { await reserve(id, 1); await expire(id); }
    await c.pool.query('TRUNCATE outbox');
    const [x, y] = await Promise.all([c.sweepExpiredReservations(), c.sweepExpiredReservations()]);
    expect(x + y).toBe(2);
    expect((await outbox()).filter((r) => r.message_type === 'InventoryReleased')).toHaveLength(2);
    expect(await level('MUG-BLUE')).toMatchObject({ reserved: 0, available: 5 });
  });
});

describe('the stock ledger is the source of truth; on_hand is its snapshot (Part 20, ADR-009)', () => {
  it('every path keeps on_hand = SUM(movements); a manual UPDATE is caught', async () => {
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_l', lines: [{ sku: 'MUG-BLUE', quantity: 2 }] }));
    await c.commandHandlers.commitReservation(command('CommitReservation', { orderId: 'ord_l', skus: ['MUG-BLUE'] }));
    await c.commandHandlers.reserveInventory(command('ReserveInventory', { orderId: 'ord_m', lines: [{ sku: 'POSTER-LTD', quantity: 1 }] }));
    await c.commandHandlers.releaseInventory(command('ReleaseInventory', { orderId: 'ord_m', skus: ['POSTER-LTD'] }));
    await adjust('TSHIRT-RED-M', -1);
    expect(await c.stock.ledgerMismatches(c.pool)).toEqual([]);

    await c.pool.query("UPDATE stock_items SET on_hand = on_hand + 5 WHERE sku = 'MUG-BLUE'");          // someone "fixes" stock by hand
    expect(await c.stock.ledgerMismatches(c.pool)).toEqual([{ sku: 'MUG-BLUE', onHand: 8, ledger: 3 }]);
  });

  it('answers "how many were on hand at time T?" by folding the ledger', async () => {
    const before = new Date();
    await new Promise((r) => { setTimeout(r, 20); });
    await adjust('MUG-BLUE', 7);
    expect(await c.stock.onHandAt(c.pool, 'MUG-BLUE', before)).toMatchObject({ onHand: 5, movements: 1 });
    expect(await c.stock.onHandAt(c.pool, 'MUG-BLUE', new Date())).toMatchObject({ onHand: 12, movements: 2 });
  });
});
