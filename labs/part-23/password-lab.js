#!/usr/bin/env node
/**
 * Part 23.1 lab — passwords.
 *
 *   A. COST OF ONE GUESS. SHA-256 (what NOT to use) vs scrypt at three OWASP-listed settings:
 *      time per hash on this CPU, memory per hash, and how long ONE core needs to try a
 *      14-million-entry leaked-password list against ONE stolen hash.
 *   B. CONCURRENT LOGINS. 32 logins at once through Node's libuv thread pool (default 4 threads):
 *      logins per second and the latency the 32nd user sees.
 *   C. USER ENUMERATION BY TIMING. The real auth-service login (PostgreSQL), 60 attempts each:
 *      wrong password for an existing account, unknown e-mail WITH the equal-time dummy hash
 *      (ShopFlow), unknown e-mail WITHOUT it.
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-23/password-lab.js
 */
import pg from 'pg';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { createPasswordHasher } from '../../services/auth-service/src/application/passwords.js';
import { makeAuth } from '../../services/auth-service/src/application/auth.js';
import { createUserRepository } from '../../services/auth-service/src/adapters/persistence/users.repository.js';
import { createRefreshTokenRepository } from '../../services/auth-service/src/adapters/persistence/refresh-tokens.repository.js';
import { createClientRepository } from '../../services/auth-service/src/adapters/persistence/clients.repository.js';
import { makeUnitOfWork } from '@shopflow/postgres';
import { loadConfig } from '../../services/auth-service/src/config.js';
import { buildContainer } from '../../services/auth-service/src/container.js';
import { migrate } from '../../services/auth-service/src/adapters/persistence/migrate.js';
import { createHttpApp } from '../../services/auth-service/src/adapters/http/app.js';
import { createRateLimiter } from '@shopflow/cache';

const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const LIST = 14_000_000;
const human = (s) => (s < 120 ? `${s.toFixed(1)} s` : s < 7_200 ? `${(s / 60).toFixed(0)} min` : s < 172_800 ? `${(s / 3_600).toFixed(1)} h` : `${(s / 86_400).toFixed(0)} days`);

// ---------------------------------------------------------------- A. cost per guess
const rows = [];
{
  const t0 = performance.now();
  for (let i = 0; i < 200_000; i += 1) createHash('sha256').update(`guess-${i}`).digest();
  const ms = (performance.now() - t0) / 200_000;
  rows.push({ algorithm: 'SHA-256 (unsalted, fast)', 'memory per hash': '—', 'ms per hash': +ms.toFixed(5), 'guesses/s, one core': Math.round(1_000 / ms), '14 M list, one core': human((LIST * ms) / 1_000) });
}
for (const [label, params] of [
  ['scrypt N=2^14 r=8 p=1', { N: 2 ** 14, r: 8, p: 1 }],
  ['scrypt N=2^15 r=8 p=3 (ShopFlow)', { N: 2 ** 15, r: 8, p: 3 }],
  ['scrypt N=2^17 r=8 p=1 (OWASP first choice)', { N: 2 ** 17, r: 8, p: 1 }],
]) {
  const h = createPasswordHasher({ algorithm: 'scrypt', scrypt: params });
  await h.hash('warm-up');
  const times = [];
  for (let i = 0; i < 6; i += 1) { const t = performance.now(); await h.hash(`password-${i}`); times.push(performance.now() - t); }
  const ms = pct(times, 0.5);
  rows.push({ algorithm: label, 'memory per hash': `${(128 * params.N * params.r) / 2 ** 20} MiB`, 'ms per hash': +ms.toFixed(1), 'guesses/s, one core': +(1_000 / ms).toFixed(1), '14 M list, one core': human((LIST * ms) / 1_000) });
}
console.log('A. Cost of one guess against one stolen hash (this CPU)');
console.table(rows);

// ---------------------------------------------------------------- B. concurrent logins
{
  const h = createPasswordHasher({ algorithm: 'scrypt' });         // ShopFlow default in Part 23
  const stored = await h.hash('correct horse battery');
  const t0 = performance.now();
  const lat = await Promise.all(Array.from({ length: 32 }, async () => { const t = performance.now(); await h.verify('correct horse battery', stored); return performance.now() - t; }));
  const total = performance.now() - t0;
  console.log(`\nB. 32 concurrent password checks (N=2^15, p=3), libuv pool = ${process.env.UV_THREADPOOL_SIZE ?? 4} threads`);
  console.table([{ 'checks/s': +(32_000 / total).toFixed(1), 'fastest ms': Math.round(Math.min(...lat)), 'slowest (32nd user) ms': Math.round(Math.max(...lat)), 'peak scrypt memory': `${(process.env.UV_THREADPOOL_SIZE ?? 4) * 32} MiB (threads × 32 MiB)` }]);
}

// ---------------------------------------------------------------- C. enumeration by timing
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `pw_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
await migrate(DATABASE_URL, quiet);
const config = loadConfig({
  NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: 'https://auth.lab', JWT_AUDIENCE: 'shopflow-api', AUTH_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  PASSWORD_HASH: 'scrypt',                                        // Part 23 measured scrypt; Part 24 switched to argon2id
});
const open = createRateLimiter({ redis: { client: { eval: async () => { throw new Error('off'); } } }, name: 'lab', limit: 1e9, windowMs: 60_000, localLimit: 1e9 });
const c = buildContainer(config, { logger: quiet, loginLimiters: { byEmail: open, byIp: open } });
await c.keyManager.bootstrap();
const app = createHttpApp({ ...c, config });
await request(app).post('/auth/register').send({ email: 'mia@example.com', password: 'correct horse battery' });

// the same service, but WITHOUT the dummy hash for unknown e-mails (the common mistake)
const hasher = createPasswordHasher({ algorithm: 'scrypt' });
hasher.burnEqualTime = async () => false;
const leakyAuth = makeAuth({
  pool: c.pool, unitOfWork: makeUnitOfWork(c.pool), users: createUserRepository(c.pool), refreshTokens: createRefreshTokenRepository(),
  clients: createClientRepository(c.pool), keyManager: c.keyManager, passwords: hasher, loginLimiters: { byEmail: open, byIp: open }, clock: { now: () => new Date() }, config, logger: quiet,
});
const leaky = createHttpApp({ ...c, auth: leakyAuth, config });

async function attempts(target, email) {
  const t = [];
  for (let i = 0; i < 60; i += 1) {
    const s = performance.now();
    const r = await request(target).post('/auth/login').send({ email, password: 'wrong guess 123' });
    t.push(performance.now() - s);
    if (r.status !== 401) throw new Error(`unexpected ${r.status}`);
  }
  return t;
}
const existing = await attempts(app, 'mia@example.com');
const unknownSafe = await attempts(app, 'nobody@example.com');
const unknownLeaky = await attempts(leaky, 'nobody@example.com');
console.log('\nC. Login with a wrong password, 60 attempts each (real auth-service + PostgreSQL); all answers 401, same body');
console.table([
  { case: 'existing account, wrong password', 'p50 ms': Math.round(pct(existing, 0.5)), 'p10–p90 ms': `${Math.round(pct(existing, 0.1))}–${Math.round(pct(existing, 0.9))}` },
  { case: 'unknown e-mail, dummy hash (ShopFlow)', 'p50 ms': Math.round(pct(unknownSafe, 0.5)), 'p10–p90 ms': `${Math.round(pct(unknownSafe, 0.1))}–${Math.round(pct(unknownSafe, 0.9))}` },
  { case: 'unknown e-mail, NO dummy hash', 'p50 ms': Math.round(pct(unknownLeaky, 0.5)), 'p10–p90 ms': `${Math.round(pct(unknownLeaky, 0.1))}–${Math.round(pct(unknownLeaky, 0.9))}` },
]);

await c.pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
