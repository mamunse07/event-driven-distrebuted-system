// Part 24.7 / 24.9 — what @shopflow/service-kit refuses, as an attacker would try it.
import { describe, it, expect, beforeAll } from 'vitest';
import { Writable } from 'node:stream';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT, base64url } from 'jose';
import { createHmac } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { authenticate, createErrorHandler, createLogger } from '../src/index.js';

const ISSUER = 'https://auth.shopflow.test';
const AUDIENCE = 'shopflow-api';
let app;
let keys;
const claims = { roles: ['customer'] };
const good = (overrides = {}) => {
  let j = new SignJWT(overrides.claims ?? claims).setProtectedHeader({ alg: 'ES256', kid: overrides.kid ?? 'k1' }).setSubject('usr_1')
    .setIssuer(overrides.iss ?? ISSUER).setAudience(overrides.aud ?? AUDIENCE).setIssuedAt();
  if (overrides.exp !== null) j = j.setExpirationTime(overrides.exp ?? '15m');
  return j.sign(overrides.key ?? keys.privateKey);
};
const raw = (header, payload, sig = '') => `${base64url.encode(JSON.stringify(header))}.${base64url.encode(JSON.stringify(payload))}.${sig}`;
const now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  keys = await generateKeyPair('ES256', { extractable: true });
  keys.publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'ES256' };
  app = express();
  app.get('/me', authenticate({ jwks: createLocalJWKSet({ keys: [keys.publicJwk] }), issuer: ISSUER, audience: AUDIENCE }), (req, res) => res.json(req.principal));
  app.use(createErrorHandler({ knownErrors: [] }));
});
const call = (token) => request(app).get('/me').set('authorization', `Bearer ${token}`);

describe('24.7 token attacks against authenticate()', () => {
  it('accepts a correct ES256 token', async () => {
    expect((await call(await good())).status).toBe(200);
  });

  it.each([
    ['alg: none (unsigned)', async () => raw({ alg: 'none', typ: 'JWT' }, { sub: 'usr_1', roles: ['admin'], iss: ISSUER, aud: AUDIENCE, iat: now(), exp: now() + 600 })],
    ['algorithm confusion: HS256 "signed" with the PUBLIC key', async () => {
      const header = { alg: 'HS256', kid: 'k1' };
      const payload = { sub: 'usr_1', roles: ['admin'], iss: ISSUER, aud: AUDIENCE, iat: now(), exp: now() + 600 };
      const body = `${base64url.encode(JSON.stringify(header))}.${base64url.encode(JSON.stringify(payload))}`;
      const sig = createHmac('sha256', JSON.stringify(keys.publicJwk)).update(body).digest('base64url');
      return `${body}.${sig}`;
    }],
    ['signed by another key', async () => good({ key: (await generateKeyPair('ES256')).privateKey })],
    ['payload edited after signing (roles → admin)', async () => {
      const [h, , s] = (await good()).split('.');
      return `${h}.${base64url.encode(JSON.stringify({ sub: 'usr_1', roles: ['admin'], iss: ISSUER, aud: AUDIENCE, iat: now(), exp: now() + 600 }))}.${s}`;
    }],
    ['expired', async () => good({ exp: now() - 60 })],
    ['no exp claim at all', async () => good({ exp: null })],
    ['wrong audience (a token for another API)', async () => good({ aud: 'partner-api' })],
    ['wrong issuer', async () => good({ iss: 'https://evil.example' })],
    ['unknown kid', async () => good({ kid: 'k_from_attacker' })],
  ])('rejects: %s', async (_label, make) => {
    const res = await call(await make());
    expect(res.status).toBe(401);
    expect(res.body.title).toBe('UNAUTHENTICATED');
  });

  it('ignores a token in the query string (tokens in URLs end up in logs and Referer headers)', async () => {
    expect((await request(app).get(`/me?access_token=${await good()}`)).status).toBe(401);
  });
});

describe('24.9 logs never contain secrets', () => {
  it('redacts tokens, passwords and secrets — also nested one level', async () => {
    const lines = [];
    const sink = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
    const real = createLogger({ service: 't', level: 'info', environment: 'test', destination: sink });
    real.info({ body: { password: 'hunter2hunter2', refreshToken: 'rt_abc' }, req: { headers: { authorization: 'Bearer eyJ…' } }, out: { accessToken: 'eyJ…', clientSecret: 'cs_x' } }, 'login');
    await new Promise((r) => { setImmediate(r); });
    const text = lines.join('');
    for (const secret of ['hunter2hunter2', 'rt_abc', 'Bearer eyJ', 'cs_x', '"accessToken":"eyJ']) expect(text).not.toContain(secret);
    expect(text).toContain('[REDACTED]');
  });
});
