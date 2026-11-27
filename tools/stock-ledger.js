#!/usr/bin/env node
/**
 * Stock ledger runbook tool (Part 20, ADR-009) — inventory_db only.
 *   DATABASE_URL=…/inventory_db node tools/stock-ledger.js                          # SKUs where on_hand ≠ SUM(movements)
 *   DATABASE_URL=…/inventory_db node tools/stock-ledger.js --sku MUG-BLUE --at 2026-10-01T00:00:00Z   # on_hand back then
 * A mismatch is never repaired by this tool. Find out which side is wrong first: a missing movement
 * (bug in a write path) or a manual UPDATE of stock_items (the ledger is right, the snapshot is not).
 */
import pg from 'pg';
import { createStockRepository } from '../services/inventory-service/src/adapters/persistence/stock.repository.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const stock = createStockRepository(pool);
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
let exitCode = 0;
if (arg('--sku')) {
  const r = await stock.onHandAt(pool, arg('--sku'), arg('--at') ?? new Date().toISOString());
  console.log(`${r.sku} at ${r.at}: on_hand ${r.onHand} (${r.movements} movements)`);
} else {
  const bad = await stock.ledgerMismatches(pool, { limit: 1000 });
  if (bad.length === 0) console.log('✔ every on_hand equals the sum of its movements');
  for (const m of bad) console.log(`✘ ${m.sku}: on_hand ${m.onHand}, ledger ${m.ledger} (difference ${m.onHand - m.ledger})`);
  exitCode = bad.length > 0 ? 1 : 0;
}
await pool.end();
process.exit(exitCode);
