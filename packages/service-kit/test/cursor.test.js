// Part 36.3 — the shared keyset cursor: bound to its query, versioned, readable across a format change.
import { describe, it, expect } from 'vitest';
import { createCursorCodec, queryFingerprint, CursorError } from '../src/index.js';

const codec = createCursorCodec({ keyLength: 2 });
const query = { sort: '-createdAt', status: 'CONFIRMED' };

describe('cursor codec', () => {
  it('round-trips the key for the same query, whatever the key order or undefined values', () => {
    const c = codec.encode(['2026-11-20T10:00:00.000Z', 'ord_1'], query);
    expect(codec.decode(c, { status: 'CONFIRMED', sort: '-createdAt', category: undefined })).toEqual(['2026-11-20T10:00:00.000Z', 'ord_1']);
  });

  it('refuses a cursor used with another filter or sort — a wrong page would be silent', () => {
    const c = codec.encode(['2026-11-20T10:00:00.000Z', 'ord_1'], query);
    for (const other of [{ ...query, status: 'CANCELLED' }, { sort: 'createdAt', status: 'CONFIRMED' }, {}]) {
      expect(() => codec.decode(c, other)).toThrow(expect.objectContaining({ code: 'CURSOR_QUERY_MISMATCH', status: 400 }));
    }
  });

  it('refuses garbage, another version and a wrong key length as INVALID_CURSOR', () => {
    const v2 = createCursorCodec({ version: 2, keyLength: 2 }).encode(['a', 'b'], query);
    const short = Buffer.from(JSON.stringify({ v: 1, k: ['a'], q: queryFingerprint(query) })).toString('base64url');
    for (const bad of ['%%%', 'bm90IGpzb24', v2, short]) {
      expect(() => codec.decode(bad, query)).toThrow(CursorError);
      expect(() => codec.decode(bad, query)).toThrow(expect.objectContaining({ code: 'INVALID_CURSOR' }));
    }
  });

  it('reads a legacy cursor, but only to continue the default listing', () => {
    const legacy = (c) => { try { const v = JSON.parse(Buffer.from(c, 'base64url')); return v.createdAt ? [v.createdAt, v.id] : null; } catch { return null; } };
    const withLegacy = createCursorCodec({ keyLength: 2, legacy });
    const old = Buffer.from(JSON.stringify({ createdAt: '2026-11-01T00:00:00.000Z', id: 'ord_9' })).toString('base64url');
    expect(withLegacy.decode(old, { sort: '-createdAt' }, { acceptLegacy: true })).toEqual(['2026-11-01T00:00:00.000Z', 'ord_9']);
    expect(() => withLegacy.decode(old, query)).toThrow(expect.objectContaining({ code: 'CURSOR_QUERY_MISMATCH' }));
  });

  it('fingerprints arrays order-independently', () => {
    expect(queryFingerprint({ status: ['A', 'B'] })).toBe(queryFingerprint({ status: ['B', 'A'] }));
    expect(queryFingerprint({ status: 'A' })).not.toBe(queryFingerprint({ status: 'B' }));
  });
});
