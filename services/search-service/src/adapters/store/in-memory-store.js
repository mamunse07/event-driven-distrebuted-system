/**
 * Search store port — in-memory adapter (tests, local experiments).
 * putProduct / putStock keep the newest version only; putSearchDoc is compare-and-set.
 * `beforeCas` lets a test squeeze a concurrent writer in between read and write.
 */
export function createInMemorySearchStore({ beforeCas } = {}) {
  const products = new Map();
  const stock = new Map();
  const docs = new Map();      // productId → { doc, rev }
  return {
    async getProduct(id) { return products.get(id) ?? null; },
    async putProduct(p) {
      const cur = products.get(p.productId);
      if (!cur || p.productVersion > cur.productVersion) products.set(p.productId, p);
    },
    async getStock(sku) { return stock.get(sku) ?? null; },
    async getStocks(skus) { return new Map(skus.filter((s) => stock.has(s)).map((s) => [s, stock.get(s)])); },
    async putStock(s) {
      const cur = stock.get(s.sku);
      if (!cur || s.stockVersion > cur.stockVersion) stock.set(s.sku, s);
    },
    async getSearchDoc(id) { return docs.get(id) ?? null; },
    /** Query side (Part 19): same semantics as the MongoDB adapter, see searchDocs there. */
    async searchDocs({ words = [], categoryPath = [], minPriceMinor, maxPriceMinor, descending = false, inStock, limit, after }) {
      const d1 = descending ? -1 : 1;
      const order = (a, b) => d1 * (a.price - b.price) || d1 * (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const key = (d) => ({ price: d.minPriceMinor, id: d._id });
      const hits = [...docs.values()].map((d) => d.doc).filter((d) => d.searchable
        && words.every((w) => d.name.toLowerCase().includes(w))
        && categoryPath.every((c, i) => d.categoryPath[i] === c)
        && (minPriceMinor === undefined || d.minPriceMinor >= minPriceMinor)
        && (maxPriceMinor === undefined || d.minPriceMinor <= maxPriceMinor)
        && (!inStock || d.inStock)
        && (!after || order(key(d), after) > 0));
      hits.sort((a, b) => order(key(a), key(b)));
      return hits.slice(0, limit);
    },
    async putSearchDoc(id, doc, expectedRev) {
      await beforeCas?.(id);
      const cur = docs.get(id);
      if ((cur?.rev ?? null) !== expectedRev) return false;
      docs.set(id, { doc, rev: (cur?.rev ?? 0) + 1 });
      return true;
    },
  };
}
