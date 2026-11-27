import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * At-rest encryption of the PSP payment token in checkout_sagas (Part 28; promised by ADR-016 for Part 24).
 *
 * AES-256-GCM. Blob = version (1 byte) | IV (12) | ciphertext | tag (16).
 * The ORDER ID is authenticated data: a blob copied into another saga's row does not decrypt.
 * A fresh random IV per seal, so sealing the same token twice gives different bytes — the migration
 * trigger relies on that to tell an old-version writer (which leaves the blob untouched) from a new one.
 * Key rotation: exercise 28.3.2 (the version byte leaves room for a key id).
 */
const VERSION = 1;

export function createTokenSealer(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('payment token key must be 32 bytes');
  return {
    seal(token, orderId) {
      if (token === null || token === undefined) return null;
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(Buffer.from(orderId));
      const body = Buffer.concat([c.update(token, 'utf8'), c.final()]);
      return Buffer.concat([Buffer.from([VERSION]), iv, body, c.getAuthTag()]);
    },
    open(blob, orderId) {
      if (blob === null || blob === undefined) return null;
      if (blob[0] !== VERSION) throw new Error(`payment token blob version ${blob[0]} unknown`);
      const d = createDecipheriv('aes-256-gcm', key, blob.subarray(1, 13));
      d.setAAD(Buffer.from(orderId));
      d.setAuthTag(blob.subarray(blob.length - 16));
      return Buffer.concat([d.update(blob.subarray(13, blob.length - 16)), d.final()]).toString('utf8');
    },
  };
}
