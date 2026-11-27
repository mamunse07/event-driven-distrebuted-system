import { generateKeyPair, exportJWK, importJWK } from 'jose';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';

/**
 * Signing keys (Part 23.2). Lifecycle:  PENDING ──publishBeforeUseMs──▶ ACTIVE ──rotation──▶ RETIRED ──retireAfterMs──▶ deleted
 *   PENDING  published in the JWKS, not used yet: every verifier's JWKS cache learns it first
 *   ACTIVE   signs every new token (exactly one)
 *   RETIRED  still published until every token it signed has expired
 * Timing rules (asserted by assertTimingRules):
 *   publishBeforeUseMs > verifiers' JWKS cache age      (else: tokens with an unknown kid)
 *   retireAfterMs      > access token TTL + clock skew  (else: valid tokens with a vanished key)
 * Private keys are stored encrypted (AES-256-GCM) with a key-encryption key from the environment;
 * a database dump alone cannot sign tokens.
 */
export function createKeyManager({ keys, kek, now = () => new Date(), publishBeforeUseMs, retireAfterMs, logger }) {
  if (kek.length !== 32) throw new Error('AUTH_KEY_ENCRYPTION_KEY must be 32 bytes (base64)');
  const encrypt = (plain) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', kek, iv);
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  };
  const decrypt = (blob) => {
    const d = createDecipheriv('aes-256-gcm', kek, blob.subarray(0, 12));
    d.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8');
  };

  async function newKey(state) {
    const kid = `k_${uuidv7()}`;
    const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
    const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' };
    const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: 'ES256' };
    await keys.insert({ kid, state, publicJwk, privateJwkEnc: encrypt(JSON.stringify(privateJwk)), at: now() });
    logger?.info({ kid, state }, 'signing key created');
    return kid;
  }

  let signer = null;                                              // { kid, key, loadedAt }
  async function activeSigner() {
    if (signer && Date.now() - signer.loadedAt < 30_000) return signer;
    const row = await keys.active();
    if (!row) throw new Error('no ACTIVE signing key — run bootstrap');
    if (signer?.kid !== row.kid) signer = { kid: row.kid, key: await importJWK(JSON.parse(decrypt(row.privateJwkEnc)), 'ES256') };
    signer.loadedAt = Date.now();
    return signer;
  }

  return {
    /** First start only: no verifier holds tokens yet, so the first key may sign at once. */
    async bootstrap() { if (!(await keys.active())) await newKey('ACTIVE'); },
    /** Start a rotation: publish a new key now; promote() activates it once caches know it. */
    async rotate() { return newKey('PENDING'); },
    /** Run every minute (worker): activate a pending key that is old enough; drop expired retired keys. */
    async promote() {
      const result = await keys.promoteAndPrune({ now: now(), publishBeforeUseMs, retireAfterMs });
      if (result.activated) { signer = null; logger?.info(result, 'signing key rotated'); }
      return result;
    },
    async jwks() { return { keys: (await keys.published({ now: now(), retireAfterMs })).map((k) => k.publicJwk) }; },
    activeSigner,
  };
}

export function assertTimingRules({ publishBeforeUseMs, retireAfterMs, verifierJwksCacheMs, accessTokenTtlS, clockSkewS = 5 }) {
  if (publishBeforeUseMs <= verifierJwksCacheMs) {
    throw new Error(`KEY_PUBLISH_BEFORE_USE (${publishBeforeUseMs} ms) must exceed the verifiers' JWKS cache (${verifierJwksCacheMs} ms)`);
  }
  if (retireAfterMs <= (accessTokenTtlS + clockSkewS) * 1000) {
    throw new Error(`KEY_RETIRE_AFTER (${retireAfterMs} ms) must exceed the access token TTL + skew (${(accessTokenTtlS + clockSkewS) * 1000} ms)`);
  }
}
