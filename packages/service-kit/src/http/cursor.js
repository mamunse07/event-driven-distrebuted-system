import { createHash } from 'node:crypto';
import { HttpError } from './http-error.js';

/**
 * Part 36.3 — one cursor format for every keyset-paginated list.
 *
 * A cursor is opaque to clients but it is still part of the API contract:
 *   - it is BOUND to the query it was made for (filters + sort). Reusing it with another filter would
 *     silently skip or repeat rows, so that is a 400 CURSOR_QUERY_MISMATCH, not a wrong page;
 *   - it is VERSIONED (`v`), and a service keeps reading the cursors it issued before a change
 *     (`legacy`), because a client may hold one across a deployment (Part 36.6);
 *   - it is NOT signed: it only positions a read inside data the caller may see anyway (the
 *     customer comes from the token, never from the cursor), and its values reach SQL as parameters.
 *
 * Format: base64url(JSON { v, k: [...key values of the last row], q: fingerprint(query) }).
 */
export class CursorError extends HttpError {
  constructor(code, message) { super(400, code, message); }
}

/** Stable fingerprint of a query: key order and undefined values do not matter. */
export function queryFingerprint(query) {
  const canonical = Object.keys(query).sort()
    .filter((k) => query[k] !== undefined && query[k] !== null)
    .map((k) => [k, Array.isArray(query[k]) ? [...query[k]].sort() : query[k]]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('base64url').slice(0, 12);
}

/**
 * @param {{ version?: number, keyLength: number, legacy?: (cursor: string) => (any[] | null) }} options
 *   keyLength — how many values the sort key has (e.g. [createdAt, id] = 2)
 *   legacy    — decodes a cursor of an older format into key values, or returns null if it is not one.
 *               A legacy cursor carries no query: the caller says, per request, whether the query is one
 *               that the old format could have been made for (`acceptLegacy`).
 */
export function createCursorCodec({ version = 1, keyLength, legacy = null }) {
  return {
    encode(key, query) {
      if (!Array.isArray(key) || key.length !== keyLength) throw new Error(`cursor key needs ${keyLength} values`);
      return Buffer.from(JSON.stringify({ v: version, k: key, q: queryFingerprint(query) })).toString('base64url');
    },

    /** @returns {any[]} the key values; throws CursorError */
    decode(cursor, query, { acceptLegacy = false } = {}) {
      let parsed = null;
      try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { /* not ours */ }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'v' in parsed) {
        if (parsed.v !== version || !Array.isArray(parsed.k) || parsed.k.length !== keyLength || typeof parsed.q !== 'string') {
          throw new CursorError('INVALID_CURSOR', 'cursor is malformed or from an unsupported version');
        }
        if (parsed.q !== queryFingerprint(query)) {
          throw new CursorError('CURSOR_QUERY_MISMATCH', 'cursor was created for different filters or sort; start again without a cursor');
        }
        return parsed.k;
      }
      const old = legacy?.(cursor);
      if (old) {
        if (!acceptLegacy) throw new CursorError('CURSOR_QUERY_MISMATCH', 'an older cursor cannot continue this query; start again without a cursor');
        return old;
      }
      throw new CursorError('INVALID_CURSOR', 'cursor is malformed');
    },
  };
}
