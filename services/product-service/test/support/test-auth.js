import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';

export const ISSUER = 'https://auth.shopflow.test';
export const AUDIENCE = 'shopflow-api';

/** A throw-away ES256 key pair, like auth-service will own in Part 23. */
export async function createTestAuth() {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key-1', alg: 'ES256', use: 'sig' };
  const jwks = createLocalJWKSet({ keys: [jwk] });

  async function token({ sub, roles = ['customer'], claims, expiresIn = '15m', issuer = ISSUER, key = privateKey }) {
    return new SignJWT(claims ?? { roles })              // claims: e.g. a service token { scope } (Part 23.5)
      .setProtectedHeader({ alg: 'ES256', kid: 'test-key-1' })
      .setSubject(sub)
      .setIssuer(issuer)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(key);
  }

  return { jwks, token, otherPrivateKey: (await generateKeyPair('ES256')).privateKey };
}
