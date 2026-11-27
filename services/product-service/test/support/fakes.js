/**
 * In-memory stand-ins for the MongoDB repositories, enforcing the same constraints
 * (unique SKU across products, optimistic version check) so service tests are meaningful.
 * The real MongoDB behaviour is covered by test/integration (needs `docker compose up mongo`).
 */
export function createInMemoryCatalog() {
  const docs = new Map();
  const outboxMessages = [];
  const skuOwner = (sku, exceptId) => [...docs.values()].find((p) => p._id !== exceptId && p.variants.some((v) => v.sku === sku));
  let seq = 0;

  const products = {
    async insert(product) {
      if (product.variants.some((v) => skuOwner(v.sku))) return { duplicateSku: true };
      docs.set(product._id, structuredClone(product));
      return { duplicateSku: false };
    },
    async replace(product, expectedVersion) {
      const current = docs.get(product._id);
      if (!current || current.version !== expectedVersion) return { matched: false, duplicateSku: false };
      if (product.variants.some((v) => skuOwner(v.sku, product._id))) return { matched: false, duplicateSku: true };
      docs.set(product._id, structuredClone(product));
      return { matched: true, duplicateSku: false };
    },
    async findById(id) { return docs.has(id) ? structuredClone(docs.get(id)) : null; },
    async listPublished({ category, afterId, limit }) {
      return [...docs.values()]
        .filter((p) => p.published && (!category || p.categoryPath.includes(category)) && (!afterId || p._id > afterId))
        .sort((a, b) => a._id.localeCompare(b._id))
        .slice(0, limit);
    },
    async findPublishedBySkus(skus) {
      return [...docs.values()].filter((p) => p.published && p.variants.some((v) => skus.includes(v.sku)));
    },
  };

  return {
    outboxMessages,
    deps: {
      products,
      outbox: { async add(messages) { outboxMessages.push(...messages); } },
      // A failed transaction must leave no trace: snapshot and restore
      async runInTransaction(fn) {
        const snapshot = structuredClone([...docs]);
        const outboxLength = outboxMessages.length;
        try {
          return await fn(null);
        } catch (err) {
          docs.clear();
          for (const [k, v] of snapshot) docs.set(k, v);
          outboxMessages.length = outboxLength;
          throw err;
        }
      },
      clock: { now: () => new Date('2026-10-07T10:00:00.000Z') },
      ids: { productId: () => `prd_${String(++seq).padStart(4, '0')}`, messageId: () => `00000000-0000-7000-8000-${String(++seq).padStart(12, '0')}` },
    },
  };
}
