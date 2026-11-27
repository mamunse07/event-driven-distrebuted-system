import { createCursorCodec } from '@shopflow/service-kit';

/**
 * Use case: keyset pagination over the caller's orders (Part 5), with Part 36.3's filter and sort.
 * The cursor (shared format, @shopflow/service-kit) is bound to { status, sort }: reusing it with another
 * filter is a 400, never a silently wrong page.
 *
 * Legacy cursors: until Part 36 the cursor was base64url({ createdAt, id }). Clients may hold one across the
 * deployment (or a canary may have issued it), so it keeps working — for the default listing it was made for.
 */
const legacy = (cursor) => {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return v && typeof v.createdAt === 'string' && typeof v.id === 'string' && !('v' in v) ? [v.createdAt, v.id] : null;
  } catch { return null; }
};
const codec = createCursorCodec({ keyLength: 2, legacy });

/**
 * `cursorFormat` (Part 36.6): 'legacy' issues the pre-Part-36 format wherever that format can express the
 * query (the default listing) — a Part 35 pod can then continue it, during the rollout and after a rollback.
 * Filtered and ascending listings are new: no old pod serves them, so they always get the bound format.
 */
export function makeListMyOrders({ orders, cursorFormat = 'legacy' }) {
  return async function listMyOrders({ principal, limit, cursor, status, sort = '-createdAt' }) {
    const query = { status, sort };
    let after;
    if (cursor) {
      const [createdAt, id] = codec.decode(cursor, query, { acceptLegacy: !status && sort === '-createdAt' });
      after = { createdAt, id };
    }
    const page = await orders.listByCustomer(principal.subject, {
      limit: limit + 1, after, status, ascending: sort === 'createdAt',
    });
    const hasMore = page.length > limit;
    const data = hasMore ? page.slice(0, limit) : page;
    const last = data.at(-1);
    if (!hasMore) return { data, nextCursor: null };
    const isDefault = !status && sort === '-createdAt';
    const nextCursor = cursorFormat === 'legacy' && isDefault
      ? Buffer.from(JSON.stringify({ createdAt: last.placedAt.toISOString(), id: last.id })).toString('base64url')
      : codec.encode([last.placedAt.toISOString(), last.id], query);
    return { data, nextCursor };
  };
}
