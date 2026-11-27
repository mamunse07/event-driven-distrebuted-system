#!/usr/bin/env node
/**
 * Part 26.5 lab — a pod whose clock runs FAST, and the real reservation sweeper (inventory-service).
 *
 * Five checkouts reserved stock 0, 5, 10, 14 and 15.5 minutes ago (by pods with correct clocks).
 * Each is still inside its payment window (saga payment timeout 15 min + 1 min grace, Part 16), so
 * none of these reservations may be released yet: RESERVATION_TTL is 20 min.
 *
 * A sweeper pod runs with its clock 0 s, 2 min, 5 min or 10 min ahead. Which reservations does it
 * release — i.e. which paying customers lose their stock? Then the same with the Part 26 clock guard
 * (measures the pod's clock against PostgreSQL's, maxSkewMs 1 000).
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-26/clock-lab.js
 */
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { createCommand } from '@shopflow/messaging';
import { createClockGuard, measureClockSkew } from '@shopflow/postgres';
import { loadConfig } from '../../services/inventory-service/src/config.js';
import { buildContainer } from '../../services/inventory-service/src/container.js';
import { migrate } from '../../services/inventory-service/src/adapters/persistence/migrate.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `clock_lab_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const MIN = 60_000;

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
await migrate(DATABASE_URL, quiet);
const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: 'i', JWT_AUDIENCE: 'a', JWKS_URL: 'http://unused.local/jwks' });
const pod = (offsetMs) => buildContainer(config, { logger: quiet, jwks: {}, clock: { now: () => new Date(Date.now() + offsetMs) } });
const base = pod(0);
const ctx = { requestId: 'lab', correlationId: 'lab' };
await base.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_lab', variants: [{ sku: 'MUG-BLUE' }] } });

// ---- A. what this machine's clock looks like against PostgreSQL
const samples = [];
for (let i = 0; i < 20; i += 1) samples.push(await measureClockSkew(base.pool));
console.log('A. This process vs PostgreSQL, 20 measurements (same machine)');
console.table([{
  'offset ms (min…max)': `${Math.min(...samples.map((s) => s.offsetMs))} … ${Math.max(...samples.map((s) => s.offsetMs))}`,
  'uncertainty ms (max)': Math.max(...samples.map((s) => s.uncertaintyMs)),
}]);

// ---- B. the sweeper on a fast pod
const AGES = [0, 5, 10, 14, 15.5];
async function setup() {
  await base.pool.query('TRUNCATE outbox, processed_messages, stock_movements, reservations, stock_items CASCADE');
  await base.catalogEventHandlers.ProductCreated({ payload: { productId: 'prd_lab', variants: [{ sku: 'MUG-BLUE' }] } });
  await base.useCases.adjustStock({ sku: 'MUG-BLUE', delta: 100, reason: 'RECEIVED', actor: 'ops', context: ctx });
  for (const age of AGES) {
    const reserver = pod(-age * MIN);                                   // a correct pod, `age` minutes ago
    await reserver.commandHandlers.reserveInventory(createCommand({
      id: randomUUID(), type: 'ReserveInventory', sentAt: new Date().toISOString(), sender: 'order-service', correlationId: 'c',
      payload: { orderId: `ord_age_${age}`, lines: [{ sku: 'MUG-BLUE', quantity: 1 }] },
    }));
    await reserver.pool.end();
  }
}
const rows = [];
for (const guarded of [false, true]) {
  for (const skewMin of [0, 2, 5, 10]) {
    await setup();
    const sweeperPod = pod(skewMin * MIN);
    let skippedByGuard = false;
    if (guarded) {
      const guard = createClockGuard({ pool: sweeperPod.pool, clock: { now: () => new Date(Date.now() + skewMin * MIN) }, maxSkewMs: 1_000 });
      await guard.start();
      await guard.run('reservation-sweeper', () => sweeperPod.sweepExpiredReservations());
      skippedByGuard = guard.stats.skipped > 0;
      await guard.stop();
    } else {
      await sweeperPod.sweepExpiredReservations();
    }
    const { rows: left } = await base.pool.query('SELECT order_id FROM reservations');
    const released = AGES.filter((a) => !left.some((r) => r.order_id === `ord_age_${a}`));
    rows.push({
      'sweeper clock': skewMin === 0 ? 'correct' : `+${skewMin} min`,
      'clock guard': guarded ? 'on (max 1 s)' : 'off',
      'released (checkout age, min)': released.length ? released.join(', ') : '—',
      'paying customers who lost their stock': released.length,
      'sweep skipped by guard': skippedByGuard,
    });
    await sweeperPod.pool.end();
  }
}
console.log('\nB. Five checkouts, all still inside their payment window (15 + 1 min); TTL 20 min. Which does the sweeper release?');
console.table(rows);

await base.pool.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
