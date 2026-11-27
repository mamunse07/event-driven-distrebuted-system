import { z } from 'zod';
import { createCursorCodec, CursorError } from '@shopflow/service-kit';

/**
 * Query side of the catalogue (Part 19.3): reads ONLY the search read model. It never calls
 * product-service or inventory-service — the read model already holds the joined, denormalised
 * answer (product + price + stock), maintained by the indexer from events (eventually consistent).
 */
export class InvalidQueryError extends Error {
  constructor(message) { super(message); this.name = 'InvalidQueryError'; }
}

const Query = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().regex(/^[a-z0-9-]+(\/[a-z0-9-]+)*$/).max(200).optional(),
  minPrice: z.coerce.number().int().min(0).optional(),
  maxPrice: z.coerce.number().int().min(0).optional(),
  sort: z.enum(['price_asc', 'price_desc']).default('price_asc'),
  inStock: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(200).optional(),
}).strict();

// The cursor carries the sort it was made for (Part 19) — and since Part 36.3, through the shared codec, the
// FILTERS too: a cursor from "kitchen" reused for "garden" was accepted until now and silently skipped rows.
// Cursors of the Part 19 format ([price, id, sort]) are still read for the same sort, as before.
const legacyFor = (sort) => (cursor) => {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Array.isArray(v) && Number.isInteger(v[0]) && typeof v[1] === 'string' && v[2] === sort ? [v[0], v[1]] : null;
  } catch { return null; }
};
function decode(cursor, query) {
  try {
    const [price, id] = createCursorCodec({ keyLength: 2, legacy: legacyFor(query.sort) }).decode(cursor, query, { acceptLegacy: true });
    if (!Number.isInteger(price) || typeof id !== 'string') throw new InvalidQueryError('invalid cursor');
    return { price, id };
  } catch (err) {
    // the problem title stays INVALID_QUERY, as since Part 19: clients may match on it
    if (err instanceof CursorError) throw new InvalidQueryError(err.code === 'CURSOR_QUERY_MISMATCH' ? 'cursor was created for a different query' : 'invalid cursor');
    throw err;
  }
}
const encode = (doc, query) => createCursorCodec({ keyLength: 2 }).encode([doc.minPriceMinor, doc._id], query);

export function makeSearchProducts({ store, cursorFormat = 'legacy' }) {
  return async function searchProducts(rawQuery) {
    const parsed = Query.safeParse(rawQuery);
    if (!parsed.success) throw new InvalidQueryError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const { q, category, minPrice, maxPrice, sort, inStock, limit, cursor } = parsed.data;
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) throw new InvalidQueryError('minPrice > maxPrice');
    const query = { q, category, minPrice, maxPrice, sort, inStock };      // what a cursor is bound to
    const docs = await store.searchDocs({
      words: (q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5),
      categoryPath: category ? category.split('/') : [],
      minPriceMinor: minPrice,
      maxPriceMinor: maxPrice,
      descending: sort === 'price_desc',
      inStock: inStock === 'true',
      limit: limit + 1,                                      // one extra row tells us whether there is a next page
      after: cursor ? decode(cursor, query) : undefined,
    });
    const page = docs.slice(0, limit);
    return {
      items: page.map((d) => ({
        productId: d._id, name: d.name, categoryPath: d.categoryPath, minPriceMinor: d.minPriceMinor,
        currency: d.currency, inStock: d.inStock, productVersion: d.productVersion,
        variants: d.variants.map(({ sku, label, priceMinor, available }) => ({ sku, label, priceMinor, available })),
      })),
      nextCursor: docs.length <= limit ? null
        : cursorFormat === 'legacy'                        // Part 36.6: the Part 19 format, readable by older pods
          ? Buffer.from(JSON.stringify([page.at(-1).minPriceMinor, page.at(-1)._id, sort])).toString('base64url')
          : encode(page.at(-1), query),
    };
  };
}
