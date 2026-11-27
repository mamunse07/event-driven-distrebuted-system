import { describe, it, expect } from 'vitest';
import { errors as joseErrors, generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose';
import { authenticate, isKeySetUnavailable } from '../src/http/authenticate.js';

// Part 32 fix: "cannot fetch the key set" is OUR failure (503), "bad token" is the client's (401)
const run = (jwks, token) => new Promise((resolve) => {
  const req = { get: () => `Bearer ${token}` };
  authenticate({ jwks, issuer: 'iss', audience: 'aud' })(req, {}, (err) => resolve(err ? err.status : 200));
});

describe('Part 32 authenticate: key set unavailable → 503, invalid token → 401', async () => {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'k' }).setSubject('usr_1').setIssuer('iss')
    .setAudience('aud').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const good = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'ES256' }] });
  const other = createLocalJWKSet({ keys: [{ ...(await exportJWK((await generateKeyPair('ES256')).publicKey)), kid: 'k', alg: 'ES256' }] });

  it('valid token, key set reachable → passes', async () => { expect(await run(good, token)).toBe(200); });
  it('signature does not verify → 401', async () => { expect(await run(other, token)).toBe(401); });
  it('the JWKS fetch fails (network) → 503', async () => {
    expect(await run(async () => { throw new TypeError('fetch failed'); }, token)).toBe(503);
  });
  it('the JWKS fetch times out → 503', async () => {
    expect(await run(async () => { throw new joseErrors.JWKSTimeout(); }, token)).toBe(503);
  });
  it('classifier: a non-200 from the JWKS URL is "unavailable", a missing kid is not', () => {
    expect(isKeySetUnavailable(new joseErrors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response'))).toBe(true);
    expect(isKeySetUnavailable(new joseErrors.JWKSNoMatchingKey())).toBe(false);
  });
});
