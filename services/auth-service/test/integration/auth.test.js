// Part 23 — auth-service against a real PostgreSQL. Tokens are verified the way every other service
// does it: through the published JWKS.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import request from 'supertest';
import express from 'express';
import { createLocalJWKSet, jwtVerify, decodeProtectedHeader } from 'jose';
import { authenticate, requireRole, requireScope, createErrorHandler } from '@shopflow/service-kit';
import { createRateLimiter } from '@shopflow/cache';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createHttpApp } from '../../src/adapters/http/app.js';
import { newClientSecret } from '../../src/application/auth.js';
import { createPasswordHasher } from '../../src/application/passwords.js';
import { createClientRepository } from '../../src/adapters/persistence/clients.repository.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `auth_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };
const ISSUER = 'https://auth.shopflow.test';
const AUDIENCE = 'shopflow-api';
const PASSWORD = 'correct horse battery';

let admin;
let c;
let app;
let t;                                                             // test clock (ms)
const env = (extra = {}) => loadConfig({
  NODE_ENV: 'test', DATABASE_URL, JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE,
  AUTH_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  ARGON2_MEMORY_KIB: '8192', ARGON2_TIME: '1',                    // fast in tests; production default m=19 MiB, t=2
  SCRYPT_N: '4096', SCRYPT_P: '1',
  KEY_PUBLISH_BEFORE_USE_MS: '660000', VERIFIER_JWKS_CACHE_MS: '600000', KEY_RETIRE_AFTER_MS: '1800000', ...extra,
});
const tinyLimiter = (limit) => createRateLimiter({ redis: { client: { eval: async () => { throw new Error('off'); } } }, name: 'x', limit, windowMs: 60_000, localLimit: limit });

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  // Part 25 erratum: was a fixed date (2026-10-11T10:00Z). Tokens signed on that clock expired 15 min later in
  // REAL time, and the parts of the test that verify through service-kit (real clock) started to fail.
  t = Math.floor(Date.now() / 1000) * 1000;
  c = buildContainer(env(), { logger: silent, clock: { now: () => new Date(t) }, loginLimiters: { byEmail: tinyLimiter(1_000), byIp: tinyLimiter(1_000) } });
  await c.keyManager.bootstrap();
  app = createHttpApp({ ...c, config: c.config });
});
beforeEach(async () => { await c.pool.query('TRUNCATE refresh_tokens, users, service_clients'); });
afterAll(async () => {
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

const jwks = async () => createLocalJWKSet((await request(app).get('/.well-known/jwks.json')).body);
const verify = async (token) => (await jwtVerify(token, await jwks(), { issuer: ISSUER, audience: AUDIENCE, algorithms: ['ES256'], currentDate: new Date(t) })).payload;
const register = (email = 'Mia@Example.com', password = PASSWORD) => request(app).post('/auth/register').send({ email, password });
const login = (email = 'mia@example.com', password = PASSWORD) => request(app).post('/auth/login').send({ email, password });
const refresh = (refreshToken) => request(app).post('/auth/refresh').send({ refreshToken });

describe('23.1–23.2 register, login, JWT', () => {
  it('Part 24 (API3/API5): a registration body cannot choose its own roles or id', async () => {
    const r = await request(app).post('/auth/register').send({ email: 'eve@example.com', password: PASSWORD, roles: ['admin'], id: 'usr_admin' });
    expect(r.status).toBe(201);
    expect(r.body.id).not.toBe('usr_admin');
    const s = (await login('eve@example.com')).body;
    expect((await verify(s.accessToken)).roles).toEqual(['customer']);
  });

  it('registers (e-mail normalised), logs in, and issues an ES256 access token that verifies through the JWKS', async () => {
    const r = await register();
    expect(r.status).toBe(201);
    expect(r.body.email).toBe('mia@example.com');
    const res = await login('MIA@example.com ');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ tokenType: 'Bearer', expiresIn: 900 });
    expect(res.body.refreshToken).toMatch(/^rt_[\w-]{43}$/);
    const claims = await verify(res.body.accessToken);
    expect(claims).toMatchObject({ sub: r.body.id, roles: ['customer'], email: 'mia@example.com', iss: ISSUER, aud: AUDIENCE });
    expect(claims.exp - claims.iat).toBe(900);
    expect(decodeProtectedHeader(res.body.accessToken)).toMatchObject({ alg: 'ES256', typ: 'JWT' });
  });

  it('refuses weak passwords and duplicate e-mails; stores only an argon2id hash', async () => {
    expect((await register('a@b.example', 'short')).body.title).toBe('WEAK_PASSWORD');
    expect((await register('a@b.example', 'Password123')).body.detail).toBe('this password is too common');
    await register();
    expect((await register('mia@example.com')).status).toBe(409);
    const { rows: [u] } = await c.pool.query('SELECT password_hash FROM users');
    expect(u.password_hash).toMatch(/^\$argon2id\$v=19\$m=8192,t=1,p=1\$/);
    expect(u.password_hash).not.toContain(PASSWORD);
  });

  it('Part 24.6: a Part 23 scrypt hash still logs in and is upgraded to argon2id at that login', async () => {
    await register();
    const old = await createPasswordHasher({ algorithm: 'scrypt', scrypt: { N: 4096, r: 8, p: 1 } }).hash(PASSWORD);
    await c.pool.query('UPDATE users SET password_hash = $1', [old]);
    expect((await login('mia@example.com', 'not the password')).status).toBe(401);
    expect((await c.pool.query('SELECT password_hash FROM users')).rows[0].password_hash).toBe(old);   // no upgrade on a failed login
    expect((await login()).status).toBe(200);
    const { rows: [u] } = await c.pool.query('SELECT password_hash FROM users');
    expect(u.password_hash).toMatch(/^\$argon2id\$/);
    expect((await login()).status).toBe(200);                                                        // the new hash verifies
  });

  it('answers "unknown e-mail" and "wrong password" identically', async () => {
    await register();
    const wrong = await login('mia@example.com', 'not the password');
    const unknown = await login('nobody@example.com', 'not the password');
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    const strip = (b) => ({ ...b, requestId: undefined, instance: undefined });
    expect(strip(wrong.body)).toEqual(strip(unknown.body));
  });

  it('limits login attempts per e-mail: 429 + Retry-After, even with the right password', async () => {
    const limited = buildContainer(env(), { logger: silent, pool: c.pool, loginLimiters: { byEmail: tinyLimiter(3), byIp: tinyLimiter(100) } });
    const limitedApp = createHttpApp({ ...limited, config: limited.config });
    await register();
    for (let i = 0; i < 3; i += 1) await request(limitedApp).post('/auth/login').send({ email: 'mia@example.com', password: 'wrong wrong wrong' });
    const r = await request(limitedApp).post('/auth/login').send({ email: 'mia@example.com', password: PASSWORD });
    expect(r.status).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('keeps private keys encrypted at rest', async () => {
    const { rows } = await c.pool.query('SELECT private_jwk_enc, public_jwk FROM signing_keys');
    for (const r of rows) {
      expect(r.private_jwk_enc.toString('utf8')).not.toContain('"d"');
      expect(r.public_jwk.d).toBeUndefined();
    }
  });
});

describe('23.3 refresh tokens: rotation and reuse detection', () => {
  it('every refresh returns a NEW refresh token; the old one presented again revokes the whole family', async () => {
    await register();
    const first = (await login()).body;
    const second = (await refresh(first.refreshToken)).body;
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(await verify(second.accessToken)).toMatchObject({ roles: ['customer'] });

    const replay = await refresh(first.refreshToken);              // a stolen copy of the first token
    expect(replay.status).toBe(401);
    expect(replay.body.title).toBe('REFRESH_TOKEN_REUSED');
    expect((await refresh(second.refreshToken)).status).toBe(401);  // the legitimate client is logged out too
    const { rows } = await c.pool.query("SELECT DISTINCT revoked_reason FROM refresh_tokens WHERE status = 'REVOKED'");
    expect(rows).toEqual([{ revoked_reason: 'REUSE_DETECTED' }]);
  });

  it('two refreshes with the same token at the same moment: one wins, the other is treated as reuse', async () => {
    await register();
    const { refreshToken } = (await login()).body;
    const [a, b] = await Promise.all([refresh(refreshToken), refresh(refreshToken)]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
    const winner = a.status === 200 ? a : b;
    expect((await refresh(winner.body.refreshToken)).status).toBe(401);   // family revoked: the client must log in again
  });

  it('a role change reaches the user at the next refresh; logout revokes only the owner\'s family', async () => {
    await register();
    await register('eve@example.com');
    const mia = (await login()).body;
    const eve = (await login('eve@example.com')).body;
    await c.users.setRoles('mia@example.com', ['customer', 'admin']);
    const refreshed = (await refresh(mia.refreshToken)).body;
    expect((await verify(refreshed.accessToken)).roles).toEqual(['customer', 'admin']);

    // Eve tries to log Mia out with Mia's refresh token: nothing happens
    expect((await request(app).post('/auth/logout').set('authorization', `Bearer ${eve.accessToken}`).send({ refreshToken: refreshed.refreshToken })).status).toBe(204);
    expect((await refresh(refreshed.refreshToken)).status).toBe(200);
  });

  it('logout: the refresh token is dead at once, the access token lives until it expires (stateless)', async () => {
    await register();
    const s = (await login()).body;
    expect((await request(app).post('/auth/logout').set('authorization', `Bearer ${s.accessToken}`).send({ refreshToken: s.refreshToken })).status).toBe(204);
    expect((await refresh(s.refreshToken)).status).toBe(401);
    await expect(verify(s.accessToken)).resolves.toBeDefined();     // still valid: ≤ 15 min (23.3)
  });
});

describe('23.5 service identity: client credentials', () => {
  const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  it('issues a 5-minute service token with the requested scopes only; refuses bad secrets and foreign scopes', async () => {
    const { secret, secretHash } = newClientSecret();
    await createClientRepository(c.pool).upsert({ clientId: 'order-service', secretHash, scopes: ['catalog.prices:read'] });
    const token = (s) => request(app).post('/oauth/token').set('authorization', basic('order-service', s)).type('form');
    const ok = await token(secret).send({ grant_type: 'client_credentials', scope: 'catalog.prices:read' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ token_type: 'Bearer', expires_in: 300, scope: 'catalog.prices:read' });
    const claims = await verify(ok.body.access_token);
    expect(claims).toMatchObject({ sub: 'svc:order-service', scope: 'catalog.prices:read' });
    expect(claims.roles).toBeUndefined();

    expect((await token('cs_wrong').send({ grant_type: 'client_credentials' })).status).toBe(401);
    expect((await token(secret).send({ grant_type: 'client_credentials', scope: 'payments:refund' })).body.error).toBe('invalid_scope');
    expect((await token(secret).send({ grant_type: 'password' })).body.error).toBe('unsupported_grant_type');

    // what a receiving service does with it (service-kit)
    const svc = express();
    const verifyCfg = { jwks: await jwks(), issuer: ISSUER, audience: AUDIENCE };
    svc.get('/internal/prices', authenticate(verifyCfg), requireScope('catalog.prices:read'), (req, res) => res.json(req.principal));
    svc.get('/admin/x', authenticate(verifyCfg), requireRole('admin'), (req, res) => res.end());
    svc.use(createErrorHandler({ knownErrors: [] }));
    const p = await request(svc).get('/internal/prices').set('authorization', `Bearer ${ok.body.access_token}`);
    expect(p.body).toMatchObject({ kind: 'service', subject: 'svc:order-service', scopes: ['catalog.prices:read'], roles: [] });
    expect((await request(svc).get('/admin/x').set('authorization', `Bearer ${ok.body.access_token}`)).status).toBe(403);
    await register();
    const userToken = (await login()).body.accessToken;
    expect((await request(svc).get('/internal/prices').set('authorization', `Bearer ${userToken}`)).status).toBe(403);
  });
});

describe('23.2 key rotation', () => {
  it('PENDING is published first, signs only after the publish delay; RETIRED stays until its tokens expired', async () => {
    await register();
    const before = (await login()).body.accessToken;
    const oldKid = decodeProtectedHeader(before).kid;
    const newKid = await c.keyManager.rotate();
    expect((await request(app).get('/.well-known/jwks.json')).body.keys.map((k) => k.kid)).toEqual([oldKid, newKid]);
    expect(decodeProtectedHeader((await login()).body.accessToken).kid).toBe(oldKid);    // still the old key

    t += 11 * 60_000;                                                // > KEY_PUBLISH_BEFORE_USE (11 min here)
    expect(await c.keyManager.promote()).toMatchObject({ activated: newKid, retired: oldKid });
    const after = (await login()).body.accessToken;
    expect(decodeProtectedHeader(after).kid).toBe(newKid);
    await expect(verify(before)).resolves.toMatchObject({ sub: expect.any(String) });   // old key still published (RETIRED)

    t += 31 * 60_000;                                                // > KEY_RETIRE_AFTER (30 min): every old token expired
    expect((await c.keyManager.promote()).deleted).toBe(1);
    expect((await request(app).get('/.well-known/jwks.json')).body.keys.map((k) => k.kid)).toEqual([newKid]);
  });

  it('refuses timing rules that would break verification', async () => {
    expect(() => env({ KEY_PUBLISH_BEFORE_USE_MS: '60000' })).not.toThrow();
    expect(() => buildContainer(env({ KEY_PUBLISH_BEFORE_USE_MS: '60000' }), { logger: silent, pool: c.pool })).toThrow(/must exceed the verifiers/);
    expect(() => buildContainer(env({ KEY_RETIRE_AFTER_MS: '600000' }), { logger: silent, pool: c.pool })).toThrow(/access token TTL/);
  });
});
