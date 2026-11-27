#!/usr/bin/env node
/**
 * Part 20.5 lab — events are forever; their shape is not.
 *
 * Three generations of the stock stream, as a store would hold them after two years:
 *   2024  StockReceived@1 { qty }                 → renamed field:  StockReceived@2 { quantity }
 *   2024  StockCorrected@1 { change }             → renamed type:   StockAdjusted@2 { delta, reason: 'CORRECTION' }
 *   2025  StockAdjusted@1 { delta }               → new field:      StockAdjusted@2 { delta, reason: 'UNKNOWN' }
 *   2026  today's events (schema 2)
 *
 * Today's fold (lib/stock-item.js) only knows the current shapes. Folded WITHOUT upcasters, what
 * goes wrong — and does it fail loudly or silently? Then: the same with upcasters on read, and
 * what upcasting costs per event.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-20/upcasting-lab.js
 */
import pg from 'pg';
import assert from 'node:assert/strict';
import { createEventStore } from './lib/event-store.js';
import { fold, initialState } from './lib/stock-item.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `es_upcast_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`) });

// pure functions, one per (type, old schema version), each one step forward; tested like any code
const upcasters = {
  'StockReceived@1': (e) => ({ schemaVersion: 2, data: { quantity: e.data.qty } }),
  'StockCorrected@1': (e) => ({ type: 'StockAdjusted', schemaVersion: 2, data: { delta: e.data.change, reason: 'CORRECTION' } }),
  'StockAdjusted@1': (e) => ({ schemaVersion: 2, data: { ...e.data, reason: 'UNKNOWN' } }),
};
const raw = createEventStore(pool);
const upcasting = createEventStore(pool, { upcasters });
await raw.init();

const stream = 'stock-MUG-OLD';
await raw.append(stream, 0, [
  { type: 'StockReceived', schemaVersion: 1, data: { qty: 50 } },                 // 2024
  { type: 'StockCorrected', schemaVersion: 1, data: { change: -3 } },             // 2024
  { type: 'StockAdjusted', schemaVersion: 1, data: { delta: -2 } },               // 2025
  { type: 'StockReceived', schemaVersion: 2, data: { quantity: 20 } },            // 2026
  { type: 'StockReserved', data: { orderId: 'ord_1', quantity: 4 } },
  { type: 'ReservationCommitted', data: { orderId: 'ord_1' } },
]);
const truth = 50 - 3 - 2 + 20 - 4;                                                // 61

const without = fold(await raw.load(stream), initialState('MUG-OLD'));
const withUp = fold(await upcasting.load(stream), initialState('MUG-OLD'));
assert.equal(withUp.onHand, truth);
console.log('A. onHand of a stream with three generations of events (correct: 61)');
console.table([
  { fold: 'without upcasters', onHand: String(without.onHand), what: 'qty → undefined: 0 + undefined = NaN; StockCorrected unknown → skipped silently' },
  { fold: 'with upcasters on read', onHand: String(withUp.onHand), what: 'every event reaches the fold in its current shape' },
]);

// a stream WITHOUT the renamed field — the dangerous case: no NaN, just a wrong number
await raw.append('stock-MUG-QUIET', 0, [
  { type: 'StockReceived', schemaVersion: 2, data: { quantity: 30 } },
  { type: 'StockCorrected', schemaVersion: 1, data: { change: -5 } },
]);
const quiet = fold(await raw.load('stock-MUG-QUIET'), initialState('MUG-QUIET')).onHand;
const quietUp = fold(await upcasting.load('stock-MUG-QUIET'), initialState('MUG-QUIET')).onHand;
console.log(`   a stream with only the renamed TYPE: without upcasters ${quiet}, with ${quietUp} — wrong, and nothing failed`);

// cost of upcasting on read
await pool.query(
  `INSERT INTO es_events (stream_id, version, type, schema_version, data)
   SELECT 'stock-BULK', g, 'StockAdjusted', CASE WHEN g % 2 = 0 THEN 1 ELSE 2 END,
          CASE WHEN g % 2 = 0 THEN '{"delta": 1}'::jsonb ELSE '{"delta": 1, "reason": "RECEIVED"}'::jsonb END
     FROM generate_series(1, 10000) g`);
const time = async (s) => { const t = []; for (let i = 0; i < 20; i += 1) { const a = performance.now(); await s.load('stock-BULK'); t.push(performance.now() - a); } t.sort((a, b) => a - b); return t[10]; };
const tRaw = await time(raw);
const tUp = await time(upcasting);
console.log('\nB. Loading 10 000 events, half of them schema 1');
console.table([
  { load: 'without upcasters', 'p50 ms': +tRaw.toFixed(2) },
  { load: 'with upcasters (5 000 upcast)', 'p50 ms': +tUp.toFixed(2) },
]);

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
