#!/usr/bin/env node
/**
 * Part 15.1 lab — the "I" in ACID, on real PostgreSQL.
 *
 * 10 units of one SKU, 50 customers try to reserve 1 unit each AT THE SAME TIME.
 * Correct result: exactly 10 reservations, on_hand = 0. Six ways to write "reserve":
 *
 *   1. read → think → write absolute value   (READ COMMITTED, PostgreSQL's default)
 *   2. read → think → write relative (-1)     (READ COMMITTED)
 *   3. SELECT … FOR UPDATE                    (what inventory-service does, Part 6)
 *   4. one conditional UPDATE … WHERE on_hand >= 1
 *   5. strategy 1 under REPEATABLE READ, with retry on serialization failure
 *   6. strategy 2 under SERIALIZABLE, with retry on serialization failure
 *
 * "think" = a 5 ms pause between read and write, standing in for application logic or a
 * network hop. Without it the race window is smaller, not gone.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-15/isolation-lab.js
 */
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `isolation_lab_${process.pid}`;
const STOCK = 10;
const CUSTOMERS = 50;

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 25 });
await pool.query(`
  CREATE TABLE stock (sku TEXT PRIMARY KEY, on_hand INT NOT NULL);
  CREATE TABLE reservations (customer INT PRIMARY KEY, sku TEXT NOT NULL);`);

const think = () => sleep(5);
const isSerializationFailure = (err) => err.code === '40001' || err.code === '40P01';

/** Each strategy: (client, customer) → true if this customer got a unit. Runs inside BEGIN/COMMIT. */
const strategies = {
  '1 read, write absolute (READ COMMITTED)': {
    isolation: 'READ COMMITTED',
    async reserve(c, customer) {
      const { rows: [s] } = await c.query("SELECT on_hand FROM stock WHERE sku = 'MUG-BLUE'");
      if (s.on_hand < 1) return false;
      await think();
      await c.query("UPDATE stock SET on_hand = $1 WHERE sku = 'MUG-BLUE'", [s.on_hand - 1]);
      await c.query("INSERT INTO reservations VALUES ($1, 'MUG-BLUE')", [customer]);
      return true;
    },
  },
  '2 read, write relative (READ COMMITTED)': {
    isolation: 'READ COMMITTED',
    async reserve(c, customer) {
      const { rows: [s] } = await c.query("SELECT on_hand FROM stock WHERE sku = 'MUG-BLUE'");
      if (s.on_hand < 1) return false;
      await think();
      await c.query("UPDATE stock SET on_hand = on_hand - 1 WHERE sku = 'MUG-BLUE'");
      await c.query("INSERT INTO reservations VALUES ($1, 'MUG-BLUE')", [customer]);
      return true;
    },
  },
  '3 SELECT … FOR UPDATE': {
    isolation: 'READ COMMITTED',
    async reserve(c, customer) {
      const { rows: [s] } = await c.query("SELECT on_hand FROM stock WHERE sku = 'MUG-BLUE' FOR UPDATE");
      if (s.on_hand < 1) return false;
      await think();
      await c.query("UPDATE stock SET on_hand = $1 WHERE sku = 'MUG-BLUE'", [s.on_hand - 1]);
      await c.query("INSERT INTO reservations VALUES ($1, 'MUG-BLUE')", [customer]);
      return true;
    },
  },
  '4 conditional UPDATE … WHERE on_hand >= 1': {
    isolation: 'READ COMMITTED',
    async reserve(c, customer) {
      await think();
      const { rowCount } = await c.query("UPDATE stock SET on_hand = on_hand - 1 WHERE sku = 'MUG-BLUE' AND on_hand >= 1");
      if (rowCount === 0) return false;
      await c.query("INSERT INTO reservations VALUES ($1, 'MUG-BLUE')", [customer]);
      return true;
    },
  },
  '5 strategy 1 + REPEATABLE READ + retry': {
    isolation: 'REPEATABLE READ',
    retry: true,
  },
  '6 strategy 2 + SERIALIZABLE + retry': {
    isolation: 'SERIALIZABLE',
    retry: true,
  },
};
strategies['5 strategy 1 + REPEATABLE READ + retry'].reserve = strategies['1 read, write absolute (READ COMMITTED)'].reserve;
strategies['6 strategy 2 + SERIALIZABLE + retry'].reserve = strategies['2 read, write relative (READ COMMITTED)'].reserve;

async function customerTries(strategy, customer, stats) {
  for (let attempt = 1; ; attempt += 1) {
    const c = await pool.connect();
    try {
      await c.query(`BEGIN ISOLATION LEVEL ${strategy.isolation}`);
      const got = await strategy.reserve(c, customer);
      await c.query('COMMIT');
      return got;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      if (!isSerializationFailure(err)) throw err;
      stats.serializationFailures += 1;
      if (!strategy.retry) return false;               // without retry, the customer just gets an error
      await sleep(Math.random() * 10 * attempt);         // jitter, Part 7
    } finally {
      c.release();
    }
  }
}

const results = [];
for (const [name, strategy] of Object.entries(strategies)) {
  await pool.query('TRUNCATE reservations, stock');
  await pool.query('INSERT INTO stock VALUES ($1, $2)', ['MUG-BLUE', STOCK]);
  const stats = { serializationFailures: 0 };
  const t = performance.now();
  await Promise.all(Array.from({ length: CUSTOMERS }, (_, i) => customerTries(strategy, i + 1, stats)));
  const ms = Math.round(performance.now() - t);
  const { rows: [r] } = await pool.query(
    "SELECT (SELECT count(*)::int FROM reservations) AS reserved, (SELECT on_hand FROM stock) AS on_hand");
  results.push({
    strategy: name,
    reserved: r.reserved,
    'on_hand after': r.on_hand,
    oversold: Math.max(0, r.reserved - STOCK),
    'on_hand + reserved (must be 10)': r.on_hand + r.reserved,
    'serialization failures': stats.serializationFailures,
    ms,
  });
}

console.log(`\n${CUSTOMERS} customers, ${STOCK} units, PostgreSQL ${(await pool.query('SHOW server_version')).rows[0].server_version}`);
console.table(results);
console.log('Correct: reserved = 10, on_hand after = 0, oversold = 0, on_hand + reserved = 10.');
console.log('on_hand + reserved > 10 → LOST UPDATE: writes overwrote each other, the stock count lies.');

await pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
