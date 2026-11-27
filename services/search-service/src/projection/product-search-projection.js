/**
 * Search read model — pure projection functions (no I/O).
 * Part 11 wires them to Kafka consumers and MongoDB upserts.
 *
 * Two independent streams feed this model, on two DIFFERENT topics:
 *   catalog.product-events.v1  (key: productId)  → product state
 *   inventory.stock-events.v1  (key: sku)        → stock state
 * Kafka orders events only within a partition, so across topics ANY interleaving
 * is possible: a StockLevelChanged can arrive before the ProductCreated it belongs to.
 * Therefore we store BOTH sides and recompute the search document from both.
 *
 * Every event carries a monotonically increasing version (product `version`,
 * per-SKU `stockVersion`). Older-or-equal versions are ignored → duplicates and
 * stale redeliveries are harmless (idempotent projection).
 */

const unchanged = (doc, reason) => ({ doc, changed: false, reason });

/**
 * Part 38.16 — which "older version → ignore" is right depends on what the event CARRIES:
 *   FULL STATE (ProductCreated, ProductUpdated): the newest one wins; anything older is already inside it.
 *   DELTA (ProductPublished): it means something only on top of version − 1. Applied on an older base it
 *     jumps the version and the next full-state event looks stale; dropped before its base it is lost. So a
 *     delta that arrives early is NOT handled now — 'missing-base' / 'version-gap' → the indexer throws, the
 *     record goes to a retry topic and comes back after its base (product-service bumps version by 1 per event).
 *   ProductPriceChanged is published WITH the ProductUpdated of the same version (product.service.js), which
 *     already carries the price: search ignores it. Before Part 38 it was applied as a delta, and the lab
 *     (labs/part-38/out-of-order-lab.js) found wrong final documents in 100 of 120 arrival orders.
 *   An unknown event type at exactly version + 1 still moves the version on — or a later delta would wait for
 *     it forever.
 */
export function applyProductEvent(current, event) {
  const p = event.payload;
  const cur = current?.productVersion ?? 0;

  switch (event.eventType) {
    case 'ProductCreated':
    case 'ProductUpdated':
      if (current && p.version <= cur) return unchanged(current, 'stale-or-duplicate');
      // Event-carried state transfer: the event holds the full product state.
      return {
        changed: true,
        doc: {
          productId: p.productId,
          name: p.name,
          categoryPath: p.categoryPath,
          published: p.published,
          variants: p.variants.map(({ sku, label, priceMinor, currency }) => ({ sku, label, priceMinor, currency })),
          productVersion: p.version,
        },
      };
    case 'ProductPriceChanged':
      return unchanged(current, 'covered-by-ProductUpdated');
    case 'ProductPublished':
      if (!current) return unchanged(null, 'missing-base');
      if (p.version <= cur) return unchanged(current, 'stale-or-duplicate');
      if (p.version > cur + 1) return unchanged(current, 'version-gap');
      return { changed: true, doc: { ...current, published: true, productVersion: p.version } };
    default:
      if (current && p.version === cur + 1) return { changed: true, doc: { ...current, productVersion: p.version } };
      return unchanged(current, 'ignored-event-type');
  }
}

export function applyStockEvent(current, event) {
  const p = event.payload;
  if (current && p.stockVersion <= current.stockVersion) return unchanged(current, 'stale-or-duplicate');
  return {
    changed: true,
    doc: { sku: p.sku, productId: p.productId, available: p.available, stockVersion: p.stockVersion },
  };
}

/** Denormalized document stored in search_db and served by GET /search. */
export function toSearchDocument(product, stockBySku) {
  const variants = product.variants.map((v) => ({ ...v, available: stockBySku.get(v.sku)?.available ?? 0 }));
  const prices = variants.map((v) => v.priceMinor);
  return {
    _id: product.productId,
    searchable: product.published,                 // unpublished products never appear
    name: product.name,
    categoryPath: product.categoryPath,
    minPriceMinor: Math.min(...prices),
    currency: variants[0]?.currency,
    inStock: variants.some((v) => v.available > 0),
    variants,
    productVersion: product.productVersion,         // freshness hint for clients (Part 19.4: read-your-writes)
  };
}
