const DUPLICATE_KEY = 11000;

/** Data access only — no business rules (layered architecture, Part 5.4). */
export function createProductRepository(db) {
  const products = db.collection('products');

  return {
    async insert(product, session) {
      try {
        await products.insertOne(product, { session });
      } catch (err) {
        if (err.code === DUPLICATE_KEY) return { duplicateSku: true };
        throw err;
      }
      return { duplicateSku: false };
    },

    /** Optimistic concurrency: succeeds only if the stored version is still expectedVersion. */
    async replace(product, expectedVersion, session) {
      try {
        const { matchedCount } = await products.replaceOne(
          { _id: product._id, version: expectedVersion },
          product,
          { session },
        );
        return { matched: matchedCount === 1, duplicateSku: false };
      } catch (err) {
        if (err.code === DUPLICATE_KEY) return { matched: false, duplicateSku: true };
        throw err;
      }
    },

    findById(id, session) {
      return products.findOne({ _id: id }, { session });
    },

    listPublished({ category, afterId, limit }) {
      const filter = { published: true };
      if (category) filter.categoryPath = category;
      if (afterId) filter._id = { $gt: afterId };
      return products.find(filter).sort({ _id: 1 }).limit(limit).toArray();
    },

    findPublishedBySkus(skus) {
      return products.find({ published: true, 'variants.sku': { $in: skus } }).toArray();
    },
  };
}
