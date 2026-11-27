// Part 36.3 — the search cursor is bound to the whole query (filters + sort), without MongoDB.
import { describe, it, expect } from 'vitest';
import { makeSearchProducts, InvalidQueryError } from '../../src/application/search-products.js';

const docs = Array.from({ length: 5 }, (_, i) => ({
  _id: `prd_${i}`, name: `Pan ${i}`, categoryPath: ['kitchen'], minPriceMinor: 1000 + i * 100, currency: 'EUR',
  inStock: true, productVersion: 1, variants: [],
}));
const store = {        // enough of the read model: price order, keyset after (price, id)
  async searchDocs({ descending, after, limit }) {
    const sorted = [...docs].sort((a, b) => (descending ? b.minPriceMinor - a.minPriceMinor : a.minPriceMinor - b.minPriceMinor));
    const rest = after ? sorted.filter((d) => (descending ? d.minPriceMinor < after.price : d.minPriceMinor > after.price)) : sorted;
    return rest.slice(0, limit);
  },
};
const search = makeSearchProducts({ store, cursorFormat: 'v1' });
const legacyIssuing = makeSearchProducts({ store });

describe('search cursor', () => {
  it('pages through; reusing the cursor with another filter or sort is refused as INVALID_QUERY', async () => {
    const p1 = await search({ category: 'kitchen', limit: '2' });
    const p2 = await search({ category: 'kitchen', limit: '2', cursor: p1.nextCursor });
    expect(p2.items.map((i) => i.productId)).toEqual(['prd_2', 'prd_3']);
    await expect(search({ category: 'garden', limit: '2', cursor: p1.nextCursor })).rejects.toThrow(InvalidQueryError);
    await expect(search({ category: 'kitchen', minPrice: '1200', limit: '2', cursor: p1.nextCursor })).rejects.toThrow(/different query/);
    await expect(search({ category: 'kitchen', sort: 'price_desc', limit: '2', cursor: p1.nextCursor })).rejects.toThrow(InvalidQueryError);
  });

  it('still reads a Part 19 cursor ([price, id, sort]) for the same sort', async () => {
    const old = Buffer.from(JSON.stringify([1100, 'prd_1', 'price_asc'])).toString('base64url');
    expect((await search({ category: 'kitchen', limit: '2', cursor: old })).items.map((i) => i.productId)).toEqual(['prd_2', 'prd_3']);
    const oldDesc = Buffer.from(JSON.stringify([1100, 'prd_1', 'price_desc'])).toString('base64url');
    await expect(search({ category: 'kitchen', limit: '2', cursor: oldDesc })).rejects.toThrow(InvalidQueryError);
    const issued = (await legacyIssuing({ category: 'kitchen', limit: '2' })).nextCursor;      // CURSOR_FORMAT=legacy
    expect(JSON.parse(Buffer.from(issued, 'base64url').toString())).toEqual([1100, 'prd_1', 'price_asc']);
  });
});
