#!/usr/bin/env node
/**
 * Part 24 lab — three attacks, run for real, and why ShopFlow's code is not exposed to them.
 *
 *   A. SQL INJECTION (PostgreSQL 16). A login lookup and an "orders" table:
 *        1. string concatenation    WHERE email = '${email}'
 *        2. parameterized           WHERE email = $1        (every ShopFlow query; tools/security-lint.js)
 *      payloads: a tautology, a stacked DROP TABLE, a UNION that reads another table.
 *      And the case parameters cannot cover: a column name in ORDER BY → allow-list.
 *   B. NOSQL OPERATOR INJECTION — the INPUT SHAPE. MongoDB is not available here, so the lab shows what
 *      reaches a handler that builds  { email: input }:  Express 5 query strings, Express with the old
 *      "extended" parser, a JSON body — and what Zod (ShopFlow) lets through. The Mongo semantics of
 *      { $ne: null } ("any value") are documented, not executed.
 *   C. PASSWORD HASHING. argon2id (OWASP's first choice, native package `argon2`) vs ShopFlow's scrypt.
 *   D. LOGIN CAPACITY. 32 concurrent password checks with the Part 23 hasher and the Part 24 one.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-24/security-lab.js
 */
import pg from 'pg';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import argon2 from 'argon2';
import { inspect } from 'node:util';
import { createPasswordHasher } from '../../services/auth-service/src/application/passwords.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `sec_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const db = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`) });
const reset = () => db.query(`
  DROP TABLE IF EXISTS users, orders;
  CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, roles TEXT);
  INSERT INTO users VALUES ('usr_admin', 'ops@shopflow.example', 'admin'), ('usr_mia', 'mia@example.com', 'customer');
  CREATE TABLE orders (id TEXT PRIMARY KEY, customer TEXT, total INT);
  INSERT INTO orders VALUES ('ord_1', 'usr_mia', 4897);`);

// ---------------------------------------------------------------- A. SQL injection
const concat = (email) => db.query(`SELECT id, roles FROM users WHERE email = '${email}'`);   // the bug
const param = (email) => db.query('SELECT id, roles FROM users WHERE email = $1', [email]);
const payloads = [
  ['normal input', 'mia@example.com'],
  ["tautology  ' OR '1'='1", "x' OR '1'='1"],
  ['stacked  \'; DROP TABLE orders; --', "x'; DROP TABLE orders; --"],
  ['UNION reads another table', "x' UNION SELECT id, total::text FROM orders --"],
];
const rows = [];
for (const [label, input] of payloads) {
  const run = async (fn) => {
    await reset();
    let out;
    try { const r = await fn(input); out = r.rows ? r.rows.map((x) => x.id).join(', ') || '(no rows)' : '(no rows)'; } catch (err) { out = `error: ${err.message.slice(0, 40)}`; }
    const { rows: [t] } = await db.query("SELECT to_regclass('orders') IS NOT NULL AS exists");
    return `${out}${t.exists ? '' : '  ⚠ orders table DROPPED'}`;
  };
  rows.push({ input: label, 'string concatenation': await run(concat), 'parameterized ($1)': await run(param) });
}
console.log('A. SQL injection against a login lookup (real PostgreSQL)');
console.table(rows);

// identifiers cannot be parameters: ORDER BY ${column} needs an allow-list
await reset();
const SORTABLE = { email: 'email', id: 'id' };
const sortConcat = (col) => db.query(`SELECT id FROM users ORDER BY ${col}`).then((r) => r.rows.map((x) => x.id).join(', '), (e) => `error: ${e.message.slice(0, 50)}`);
const sortAllow = (col) => (SORTABLE[col] ? db.query(`SELECT id FROM users ORDER BY ${SORTABLE[col]}`).then((r) => r.rows.map((x) => x.id).join(', ')) : Promise.resolve('400 INVALID_SORT'));   // security-ok: SQL-DYNAMIC allow-listed identifier
const attack = '(CASE WHEN (SELECT roles FROM users WHERE id=\'usr_admin\')=\'admin\' THEN id ELSE email END)';
console.log('\n   ORDER BY a column chosen by the client (parameters cannot bind identifiers):');
console.table([
  { sort: 'email', 'concatenated': await sortConcat('email'), 'allow-list': await sortAllow('email') },
  { sort: 'boolean probe (CASE … SELECT roles …)', 'concatenated': await sortConcat(attack), 'allow-list': await sortAllow(attack) },
]);

// ---------------------------------------------------------------- B. NoSQL operator injection: input shapes
function appWith(parser) {
  const app = express();
  if (parser) app.set('query parser', parser);
  app.use(express.json());
  const naive = (input) => ({ email: input });                              // what a naive handler sends to Mongo
  const Login = z.object({ email: z.string().email(), password: z.string() }).strict();
  app.get('/q', (req, res) => res.json({ filter: { email: req.query.email ?? '<undefined>' } }));
  app.post('/b', (req, res) => res.json({ filter: naive(req.body.email) }));
  app.post('/zod', (req, res) => {
    const r = Login.safeParse(req.body);
    return r.success ? res.json({ filter: naive(r.data.email) }) : res.status(400).json({ rejected: r.error.issues[0].message });
  });
  return app;
}
const show = (r) => (r.status === 400 ? `400 ${JSON.stringify(r.body.rejected)}` : inspect(r.body.filter));
const e5 = appWith(null);
const legacy = appWith('extended');
console.log('\nB. What reaches a handler that queries MongoDB with { email: <input> }  (MongoDB itself not run here)');
console.table([
  { request: 'GET ?email[$ne]=x  — Express 5 default parser', 'filter built': show(await request(e5).get('/q?email[$ne]=x')) },
  { request: 'GET ?email[$ne]=x  — "extended" parser (Express 4 default)', 'filter built': show(await request(legacy).get('/q?email[$ne]=x')) },
  { request: 'POST {"email":{"$ne":null}}  — JSON body, no validation', 'filter built': show(await request(e5).post('/b').send({ email: { $ne: null } })) },
  { request: 'POST {"email":{"$ne":null}}  — Zod strict schema (ShopFlow)', 'filter built': show(await request(e5).post('/zod').send({ email: { $ne: null }, password: 'x' })) },
]);
console.log('   In MongoDB, { email: { $ne: null } } matches EVERY document with an e-mail: "log in as the first user".');

// ---------------------------------------------------------------- C. argon2id vs scrypt
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
async function time(fn, n = 7) { await fn(); const t = []; for (let i = 0; i < n; i += 1) { const s = performance.now(); await fn(); t.push(performance.now() - s); } return median(t); }
const scrypt = createPasswordHasher({ algorithm: 'scrypt' });
const c = [
  { algorithm: 'scrypt N=2^15 r=8 p=3 (ShopFlow, Part 23)', memory: '32 MiB', 'ms per hash': Math.round(await time(() => scrypt.hash('correct horse battery'))) },
  { algorithm: 'argon2id m=19 MiB t=2 p=1 (OWASP minimum)', memory: '19 MiB', 'ms per hash': Math.round(await time(() => argon2.hash('correct horse battery', { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 }))) },
  { algorithm: 'argon2id m=46 MiB t=1 p=1 (OWASP)', memory: '46 MiB', 'ms per hash': Math.round(await time(() => argon2.hash('correct horse battery', { type: argon2.argon2id, memoryCost: 47_104, timeCost: 1, parallelism: 1 }))) },
  { algorithm: 'argon2id m=64 MiB t=3 p=4 (package default)', memory: '64 MiB', 'ms per hash': Math.round(await time(() => argon2.hash('correct horse battery', { type: argon2.argon2id }))) },
];
console.log('\nC. Password hashing on this CPU (2 cores)');
console.table(c);

// D. what the switch means for login capacity: 32 concurrent password checks, ShopFlow's hasher before/after
async function burst(h) {
  const stored = await h.hash('correct horse battery');
  const t0 = performance.now();
  const lat = await Promise.all(Array.from({ length: 32 }, async () => { const t = performance.now(); await h.verify('correct horse battery', stored); return performance.now() - t; }));
  return { 'checks/s': +(32_000 / (performance.now() - t0)).toFixed(1), 'slowest of 32 (ms)': Math.round(Math.max(...lat)) };
}
console.log(`\nD. 32 concurrent logins, libuv pool = ${process.env.UV_THREADPOOL_SIZE ?? 4} threads`);
console.table([
  { hasher: 'scrypt N=2^15 p=3 (Part 23)', ...(await burst(createPasswordHasher({ algorithm: 'scrypt' }))) },
  { hasher: 'argon2id m=19 MiB t=2 (Part 24 default)', ...(await burst(createPasswordHasher())) },
]);

await db.end();
await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
await admin.end();
