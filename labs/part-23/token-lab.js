#!/usr/bin/env node
/**
 * Part 23.2–23.3 lab — tokens over time.
 *
 *   A. REFRESH RACE. 50 sessions; each client refreshes twice at the same moment (two browser tabs,
 *      or a retry after a timeout). Strict rotation with reuse detection (ShopFlow): how many sessions
 *      end up logged out? And with a client that refreshes through ONE shared promise (single-flight)?
 *   B. KEY ROTATION vs VERIFIER CACHES. auth-service on a real port; two verifiers fetch its JWKS:
 *        jose  createRemoteJWKSet — re-fetches on an unknown kid, but at most once per cooldown
 *        strict a verifier that refreshes only when its cache expires (a partner, an older proxy)
 *      Times are scaled down: cache 4 s (real: 10 min), jose cooldown 2 s (real default: 30 s).
 *        1. rotate and ACTIVATE AT ONCE        (the mistake the startup assertion forbids)
 *        2. rotate, publish 5 s, then activate  (ShopFlow: KEY_PUBLISH_BEFORE_USE > verifier cache)
 *      For 6 s after activation, a fresh token every 100 ms: how many does each verifier reject?
 *
 *   ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node labs/part-23/token-lab.js
 */
import pg from 'pg';
import request from 'supertest';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRemoteJWKSet, createLocalJWKSet, jwtVerify, decodeProtectedHeader } from 'jose';
import { createRateLimiter } from '@shopflow/cache';
import { loadConfig } from '../../services/auth-service/src/config.js';
import { buildContainer } from '../../services/auth-service/src/container.js';
import { migrate } from '../../services/auth-service/src/adapters/persistence/migrate.js';
import { createHttpApp } from '../../services/auth-service/src/adapters/http/app.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `token_lab_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
await migrate(DATABASE_URL, quiet);
const open = createRateLimiter({ redis: { client: { eval: async () => { throw new Error('off'); } } }, name: 'lab', limit: 1e9, windowMs: 60_000, localLimit: 1e9 });
const ISSUER = 'https://auth.lab';
const AUDIENCE = 'shopflow-api';
const make = (extra) => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, AUTH_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
    SCRYPT_N: '4096', SCRYPT_P: '1', KEY_RETIRE_AFTER_MS: '1800000', ...extra,
  });
  const c = buildContainer(config, { logger: quiet, loginLimiters: { byEmail: open, byIp: open } });
  return { c, app: createHttpApp({ ...c, config }) };
};

// ---------------------------------------------------------------- A. refresh race
const { c, app } = make({ KEY_PUBLISH_BEFORE_USE_MS: '660000', VERIFIER_JWKS_CACHE_MS: '600000' });
await c.keyManager.bootstrap();
await request(app).post('/auth/register').send({ email: 'mia@example.com', password: 'correct horse battery' });
const login = async () => (await request(app).post('/auth/login').send({ email: 'mia@example.com', password: 'correct horse battery' })).body;
const refresh = (rt) => request(app).post('/auth/refresh').send({ refreshToken: rt });

async function naiveClient() {
  const s = await login();
  await Promise.all([refresh(s.refreshToken), refresh(s.refreshToken)]);       // two tabs, same stored token
  // is the session still alive? (any ACTIVE token left in its family)
  const { rows } = await c.pool.query("SELECT count(*)::int AS active FROM refresh_tokens WHERE status = 'ACTIVE' AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = sha256($1::bytea))", [Buffer.from(s.refreshToken)]);
  return rows[0].active > 0;
}
function singleFlightClient(session) {
  let inflight = null;
  return () => {
    inflight ??= refresh(session.refreshToken).then((r) => { session.refreshToken = r.body.refreshToken; return r; }).finally(() => { inflight = null; });
    return inflight;
  };
}
let naiveAlive = 0;
let sfAlive = 0;
for (let i = 0; i < 50; i += 1) {
  if (await naiveClient()) naiveAlive += 1;
  const s = await login();
  const doRefresh = singleFlightClient(s);
  await Promise.all([doRefresh(), doRefresh()]);                             // both tabs ask; one request goes out
  if ((await refresh(s.refreshToken)).status === 200) sfAlive += 1;
}
console.log('A. 50 sessions, each refreshing twice at the same moment');
console.table([
  { client: 'two independent refreshes', 'sessions still logged in': `${naiveAlive} / 50`, why: 'the second refresh presents a ROTATED token → reuse → family revoked' },
  { client: 'single-flight refresh (one shared promise)', 'sessions still logged in': `${sfAlive} / 50`, why: 'one refresh, both tabs get the new token' },
]);
await c.pool.query('TRUNCATE refresh_tokens');

// ---------------------------------------------------------------- B. key rotation vs caches
async function rotationScenario(label, { publishWaitMs }) {
  // a fresh key set for each scenario
  await c.pool.query('TRUNCATE signing_keys');
  const { c: k, app: a } = make({ KEY_PUBLISH_BEFORE_USE_MS: String(publishWaitMs + 1), VERIFIER_JWKS_CACHE_MS: String(publishWaitMs) });
  await k.keyManager.bootstrap();
  const server = await new Promise((r) => { const s = a.listen(0, () => r(s)); });
  const jwksUrl = new URL(`http://127.0.0.1:${server.address().port}/.well-known/jwks.json`);
  const joseVerifier = createRemoteJWKSet(jwksUrl, { cacheMaxAge: 4_000, cooldownDuration: 2_000 });
  let strictCache = null;
  const strictVerifier = async (header, token) => {
    if (!strictCache || Date.now() - strictCache.at > 4_000) strictCache = { at: Date.now(), set: createLocalJWKSet(await (await fetch(jwksUrl)).json()) };
    return strictCache.set(header, token);
  };
  const tokenNow = async () => (await request(a).post('/auth/login').send({ email: 'mia@example.com', password: 'correct horse battery' })).body.accessToken;
  const verify = (jwks, t) => jwtVerify(t, jwks, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['ES256'] }).then(() => true, () => false);

  const first = await tokenNow();                                         // both verifiers load the JWKS now
  await verify(joseVerifier, first);
  await verify(strictVerifier, first);
  await k.keyManager.rotate();                                            // new key: PENDING, published
  await sleep(publishWaitMs + 50);
  await k.keyManager.promote();                                           // … and now it signs
  const results = { jose: 0, strict: 0, tokens: 0, newKid: 0 };
  const end = Date.now() + 6_000;
  while (Date.now() < end) {
    const t = await tokenNow();
    results.tokens += 1;
    if (decodeProtectedHeader(t).kid !== decodeProtectedHeader(first).kid) results.newKid += 1;
    if (!(await verify(joseVerifier, t))) results.jose += 1;
    if (!(await verify(strictVerifier, t))) results.strict += 1;
    await sleep(100);
  }
  server.close();
  await k.pool.end();
  return { scenario: label, 'tokens (new key)': `${results.tokens} (${results.newKid})`, 'rejected by jose verifier': results.jose, 'rejected by strict-cache verifier': results.strict };
}
const rows = [
  await rotationScenario('1. activate at once', { publishWaitMs: 0 }),
  await rotationScenario('2. publish 5 s first (> 4 s cache)', { publishWaitMs: 5_000 }),
];
console.log('\nB. Key rotation; verifier cache 4 s, jose cooldown 2 s (scaled from 10 min / 30 s); 6 s of fresh tokens after activation');
console.table(rows);

await c.pool.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.end();
process.exit(0);
