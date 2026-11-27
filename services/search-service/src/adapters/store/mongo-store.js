/**
 * Search store port — MongoDB adapter (search_db). Same contract as the in-memory adapter.
 * ⚠ Not executed in the book's build environment (no MongoDB there); the store contract test in
 * test/integration/search-indexer.test.js and search-api.test.js run against it when MONGO_URL is set.
 */
export function createMongoSearchStore(db) {
  const products = db.collection('product_state');
  const stock = db.collection('stock_state');
  const docs = db.collection('search_documents');
  const isDuplicateKey = (err) => err?.code === 11000;

  return {
    async init() {
      await docs.createIndex({ searchable: 1, categoryPath: 1, minPriceMinor: 1 });
      await docs.createIndex({ searchable: 1, minPriceMinor: 1, _id: 1 });      // GET /search sort + keyset (Part 19)
      await stock.createIndex({ productId: 1 });
    },
    async getProduct(id) { return products.findOne({ _id: id }, { projection: { _id: 0 } }); },
    async putProduct(p) {
      // upsert only when newer; an older version matches nothing and the insert hits the duplicate key
      try {
        await products.updateOne({ _id: p.productId, productVersion: { $lt: p.productVersion } }, { $set: p }, { upsert: true });
      } catch (err) { if (!isDuplicateKey(err)) throw err; }
    },
    async getStock(sku) { return stock.findOne({ _id: sku }, { projection: { _id: 0 } }); },
    async getStocks(skus) {
      const rows = await stock.find({ _id: { $in: skus } }, { projection: { _id: 0 } }).toArray();
      return new Map(rows.map((r) => [r.sku, r]));
    },
    async putStock(s) {
      try {
        await stock.updateOne({ _id: s.sku, stockVersion: { $lt: s.stockVersion } }, { $set: s }, { upsert: true });
      } catch (err) { if (!isDuplicateKey(err)) throw err; }
    },
    async getSearchDoc(id) {
      const row = await docs.findOne({ _id: id });
      if (!row) return null;
      const { rev, ...doc } = row;
      return { doc, rev };
    },
    /**
     * Query side (Part 19). Keyset pagination on (minPriceMinor, _id) — stable under inserts,
     * no OFFSET scans. Name matching is a case-insensitive substring per word: good enough for a
     * catalogue of thousands; relevance ranking, stemming, typos → OpenSearch (Part 44).
     */
    async searchDocs({ words = [], categoryPath = [], minPriceMinor, maxPriceMinor, descending = false, inStock, limit, after }) {
      const [d1, cmp] = descending ? [-1, '$lt'] : [1, '$gt'];
      const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const filter = { searchable: true };
      if (words.length) filter.$and = words.map((w) => ({ name: { $regex: escape(w), $options: 'i' } }));
      categoryPath.forEach((c, i) => { filter[`categoryPath.${i}`] = c; });
      if (minPriceMinor !== undefined || maxPriceMinor !== undefined) {
        filter.minPriceMinor = {
          ...(minPriceMinor !== undefined && { $gte: minPriceMinor }),
          ...(maxPriceMinor !== undefined && { $lte: maxPriceMinor }),
        };
      }
      if (inStock) filter.inStock = true;
      // keyset after the cursor; ANDed so it cannot overwrite a price range on minPriceMinor
      if (after) (filter.$and ??= []).push({ $or: [{ minPriceMinor: { [cmp]: after.price } }, { minPriceMinor: after.price, _id: { [cmp]: after.id } }] });
      return docs.find(filter, { projection: { rev: 0 } }).sort({ minPriceMinor: d1, _id: d1 }).limit(limit).toArray();
    },
    async putSearchDoc(id, doc, expectedRev) {
      const { _id, ...fields } = doc;
      if (expectedRev === null) {
        try { await docs.insertOne({ _id: id, ...fields, rev: 1 }); return true; } catch (err) {
          if (isDuplicateKey(err)) return false;
          throw err;
        }
      }
      const r = await docs.updateOne({ _id: id, rev: expectedRev }, { $set: fields, $inc: { rev: 1 } });
      return r.matchedCount === 1;
    },
  };
}
