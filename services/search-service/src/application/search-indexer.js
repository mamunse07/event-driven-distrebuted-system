import { applyProductEvent, applyStockEvent, toSearchDocument } from '../projection/product-search-projection.js';

/**
 * Kafka → search read model.
 *
 * Two topics feed ONE document: catalog.product-events.v1 (key productId) and
 * inventory.stock-events.v1 (key sku). Each SIDE has a single writer per key (one partition
 * → one consumer at a time), so the side states never race. The combined search document does:
 * the product event for P and a stock event for one of P's SKUs live in DIFFERENT partitions,
 * possibly handled by DIFFERENT worker instances at the same moment.
 *
 * Fix: (1) store the side first, (2) recompute the document from the stored sides,
 * (3) write it with compare-and-set on a revision; on conflict re-read and recompute.
 * Because every writer stores its side BEFORE recomputing, whoever writes last has seen
 * both newest sides → the document converges.
 */
/** Part 38.16: a delta that arrived before the version it builds on — transient: the retry topic brings it back later */
export class OutOfOrderError extends Error {
  constructor(message) { super(message); this.name = 'OutOfOrderError'; }
}

export function makeSearchIndexer({ store, logger = console, maxAttempts = 10 }) {
  async function rebuild(productId) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const current = await store.getSearchDoc(productId);           // { doc, rev } | null
      const product = await store.getProduct(productId);
      if (!product) return 'waiting-for-product';                     // stock arrived first: nothing to show yet
      const stock = await store.getStocks(product.variants.map((v) => v.sku));
      const doc = toSearchDocument(product, stock);
      if (await store.putSearchDoc(productId, doc, current?.rev ?? null)) return 'written';
      logger.debug?.({ productId, attempt }, 'search document changed underneath — recomputing');
    }
    throw new Error(`could not rebuild search document ${productId}: too much contention`); // transient → retry
  }

  return async function index(envelope) {
    const p = envelope.payload;
    let r;
    if (envelope.eventType === 'StockLevelChanged') {
      r = applyStockEvent(await store.getStock(p.sku), envelope);
      if (r.changed) await store.putStock(r.doc);
    } else {
      r = applyProductEvent(await store.getProduct(p.productId), envelope);
      if (r.changed) await store.putProduct(r.doc);
    }
    if (r.reason === 'missing-base' || r.reason === 'version-gap') {
      throw new OutOfOrderError(`${envelope.eventType} v${p.version} for ${p.productId}: ${r.reason} (have v${r.doc?.productVersion ?? 'none'})`);
    }
    if (r.reason === 'ignored-event-type' || r.reason === 'covered-by-ProductUpdated') return { outcome: r.reason };
    // Rebuild EVEN IF the side was a duplicate: if we crashed after writing the side but before
    // writing the document, the redelivery sees "stale-or-duplicate" — and the document would stay
    // old until the next event for this product. Rebuilding is idempotent (CAS), so it is safe.
    const outcome = await rebuild(p.productId);
    return { outcome: r.changed ? outcome : `${r.reason}+${outcome}` };
  };
}
