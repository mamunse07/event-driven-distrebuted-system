import { describe, it, expect } from 'vitest';
import { applyProductEvent, applyStockEvent, toSearchDocument } from '../src/projection/product-search-projection.js';

const productEvent = (eventType, version, extra = {}) => ({
  eventType,
  payload: {
    productId: 'prd_1',
    name: 'Red T-Shirt',
    categoryPath: ['clothing'],
    published: false,
    variants: [{ sku: 'TSHIRT-RED-M', label: 'M', priceMinor: 1999, currency: 'EUR' }],
    version,
    ...extra,
  },
});
const stockEvent = (available, stockVersion) => ({
  eventType: 'StockLevelChanged',
  payload: { sku: 'TSHIRT-RED-M', productId: 'prd_1', onHand: available, available, stockVersion },
});

/** Tiny in-memory store that applies events like the Part 11 consumer will. */
function store() {
  let product = null;
  const stock = new Map();
  return {
    product: (e) => { product = applyProductEvent(product, e).doc ?? product; },
    stock: (e) => {
      const r = applyStockEvent(stock.get(e.payload.sku), e);
      if (r.changed) stock.set(e.payload.sku, r.doc);
    },
    view: () => (product ? toSearchDocument(product, stock) : null),
  };
}

describe('product search projection', () => {
  it('builds a searchable, in-stock document from both streams', () => {
    const s = store();
    s.product(productEvent('ProductCreated', 1));
    s.product(productEvent('ProductPublished', 2));
    s.stock(stockEvent(10, 1));
    expect(s.view()).toMatchObject({ searchable: true, inStock: true, minPriceMinor: 1999 });
  });

  it('handles stock arriving BEFORE the product exists (cross-topic reordering)', () => {
    const s = store();
    s.stock(stockEvent(5, 1));                       // inventory topic was faster
    expect(s.view()).toBeNull();                      // nothing to show yet — but not lost
    s.product(productEvent('ProductCreated', 1, { published: true }));
    expect(s.view()).toMatchObject({ inStock: true, variants: [{ available: 5 }] });
  });

  it('ignores stale and duplicate events using versions', () => {
    const s = store();
    s.product(productEvent('ProductUpdated', 3, { name: 'New name', published: true }));
    s.product(productEvent('ProductCreated', 1));     // late, older → ignored
    s.product(productEvent('ProductUpdated', 3, { name: 'New name', published: true })); // duplicate
    expect(s.view().name).toBe('New name');

    s.stock(stockEvent(0, 7));
    s.stock(stockEvent(4, 6));                        // older stock level → ignored
    expect(s.view().inStock).toBe(false);
  });

  it('never shows unpublished products', () => {
    const s = store();
    s.product(productEvent('ProductCreated', 1));
    s.stock(stockEvent(10, 1));
    expect(s.view().searchable).toBe(false);
  });

  it('reports a missing base instead of inventing state', () => {
    const r = applyProductEvent(null, productEvent('ProductPublished', 2));
    expect(r).toEqual({ doc: null, changed: false, reason: 'missing-base' });
  });

  // Part 38.16: a delta applies only on top of version − 1; a full-state event may jump
  it('a delta that skips a version waits (version-gap); a full-state event does not', () => {
    const base = applyProductEvent(null, productEvent('ProductCreated', 1)).doc;
    expect(applyProductEvent(base, productEvent('ProductPublished', 3)).reason).toBe('version-gap');
    expect(applyProductEvent(base, productEvent('ProductUpdated', 3)).changed).toBe(true);
    expect(applyProductEvent(base, productEvent('ProductPriceChanged', 2)).reason).toBe('covered-by-ProductUpdated');
  });
});
