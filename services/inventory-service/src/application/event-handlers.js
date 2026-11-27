/**
 * Reacts to catalog events (replicated data, Part 6.4): every SKU announced by
 * product-service gets a stock row with on_hand = 0. Idempotent by construction.
 */
export function makeCatalogEventHandlers({ unitOfWork, stock }) {
  async function onProductCatalogChanged(event) {
    const { productId, variants } = event.payload;
    return unitOfWork((tx) => stock.ensureStockItems(tx, productId, variants.map((v) => v.sku)));
  }
  return { ProductCreated: onProductCatalogChanged, ProductUpdated: onProductCatalogChanged };
}
