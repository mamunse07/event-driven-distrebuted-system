import { createEvent, toOutboxMessage } from '@shopflow/messaging';
import { createCursorCodec } from '@shopflow/service-kit';
import { CatalogError } from './errors.js';

const TOPIC = 'catalog.product-events.v1';
const MAX_VARIANTS = 100;
const STORE_CURRENCY = 'EUR'; // v1: single-currency store (Part 4.1)
const cursors = createCursorCodec({ keyLength: 1, legacy: (c) => (/^prd_[A-Za-z0-9-]{1,64}$/.test(c) ? [c] : null) });

/**
 * Catalog business logic (supporting subdomain → layered, Part 5.6).
 * Dependencies are injected so tests can use in-memory fakes.
 */
export function createProductService({ products, outbox, runInTransaction, clock, ids, cache = null, cursorFormat = 'legacy' }) {
  // Part 21: write-through AFTER the commit (a transaction may still retry or roll back inside
  // runInTransaction). The version makes the cache refuse anything older (Redis compare-and-set).
  const cacheWrite = async (product) => { await cache?.put(product._id, product, product.version); };

  function event(type, product, payload, context) {
    const envelope = createEvent({
      id: ids.messageId(),
      type,
      occurredAt: clock.now().toISOString(),
      producer: 'product-service',
      aggregateType: 'Product',
      aggregateId: product._id,
      correlationId: context.correlationId,
      causationId: context.requestId,
      payload: { productId: product._id, ...payload, version: product.version },
    });
    return toOutboxMessage(envelope, { destination: TOPIC, routingKey: product._id }); // key = productId
  }

  // Event-carried state transfer: consumers (search, inventory) get everything they need.
  const fullState = (p) => ({
    name: p.name,
    categoryPath: p.categoryPath,
    published: p.published,
    variants: p.variants.map(({ sku, label, attributes, priceMinor, currency }) => ({ sku, label, attributes, priceMinor, currency })),
  });

  function validateVariants(variants) {
    if (variants.length === 0 || variants.length > MAX_VARIANTS) {
      throw new CatalogError('INVALID_VARIANTS', `a product needs 1–${MAX_VARIANTS} variants`);
    }
    const skus = variants.map((v) => v.sku);
    if (new Set(skus).size !== skus.length) throw new CatalogError('DUPLICATE_SKU', 'SKUs must be unique within a product');
    if (variants.some((v) => v.currency !== STORE_CURRENCY)) {
      throw new CatalogError('UNSUPPORTED_CURRENCY', `all prices must be in ${STORE_CURRENCY}`);
    }
  }

  async function createProduct(input, { context }) {
    validateVariants(input.variants);
    const now = clock.now();
    const product = {
      _id: ids.productId(),
      name: input.name,
      description: input.description ?? '',
      categoryPath: input.categoryPath,
      variants: input.variants,
      published: false,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    await runInTransaction(async (session) => {
      const { duplicateSku } = await products.insert(product, session);
      if (duplicateSku) throw new CatalogError('SKU_ALREADY_EXISTS', 'one of the SKUs belongs to another product');
      await outbox.add([event('ProductCreated', product, fullState(product), context)], session);
    });
    await cacheWrite(product);
    return product;
  }

  async function updateProduct(productId, expectedVersion, patch, { context }) {
    const updated = await runInTransaction(async (session) => {
      const current = await products.findById(productId, session);
      if (!current) throw new CatalogError('NOT_FOUND', `product ${productId} not found`);
      if (current.version !== expectedVersion) {
        throw new CatalogError('VERSION_CONFLICT', 'the product was changed by someone else', { currentVersion: current.version });
      }

      const variants = patch.variants ?? current.variants;
      validateVariants(variants);
      // SKUs are referenced by orders and stock — they can be added, never removed (v1 rule)
      const removed = current.variants.filter((old) => !variants.some((v) => v.sku === old.sku)).map((v) => v.sku);
      if (removed.length > 0) {
        throw new CatalogError('VARIANT_REMOVAL_NOT_SUPPORTED', 'variants cannot be removed; unpublish the product instead', { skus: removed });
      }

      const next = {
        ...current,
        ...patch,
        variants,
        version: current.version + 1,
        updatedAt: clock.now(),
      };
      const { matched, duplicateSku } = await products.replace(next, expectedVersion, session);
      if (duplicateSku) throw new CatalogError('SKU_ALREADY_EXISTS', 'one of the SKUs belongs to another product');
      if (!matched) throw new CatalogError('VERSION_CONFLICT', 'the product was changed by someone else');

      const priceChanges = variants
        .map((v) => ({ v, old: current.variants.find((o) => o.sku === v.sku) }))
        .filter(({ v, old }) => old && old.priceMinor !== v.priceMinor)
        .map(({ v, old }) => event('ProductPriceChanged', next, {
          sku: v.sku, oldPriceMinor: old.priceMinor, newPriceMinor: v.priceMinor, currency: v.currency,
        }, context));

      await outbox.add([event('ProductUpdated', next, fullState(next), context), ...priceChanges], session);
      return next;
    });
    await cacheWrite(updated);
    return updated;
  }

  async function publishProduct(productId, expectedVersion, { context }) {
    const published = await runInTransaction(async (session) => {
      const current = await products.findById(productId, session);
      if (!current) throw new CatalogError('NOT_FOUND', `product ${productId} not found`);
      if (current.published) return current;              // idempotent: no new event
      if (current.version !== expectedVersion) {
        throw new CatalogError('VERSION_CONFLICT', 'the product was changed by someone else', { currentVersion: current.version });
      }
      const now = clock.now();
      const next = { ...current, published: true, publishedAt: now, version: current.version + 1, updatedAt: now };
      const { matched } = await products.replace(next, expectedVersion, session);
      if (!matched) throw new CatalogError('VERSION_CONFLICT', 'the product was changed by someone else');
      await outbox.add([event('ProductPublished', next, { publishedAt: now.toISOString() }, context)], session);
      return next;
    });
    await cacheWrite(published);
    return published;
  }

  /**
   * Public product page: cache-aside (Part 21). Unknown ids are cached as "not found" for 30 s.
   * Part 25.4: MongoDB down → a cached copy is served (onStaleIfError marks the response degraded).
   * Safe for money: checkout never prices from this cache (GET /internal/prices, PRICE_CHANGED → 422).
   */
  async function getPublishedProduct(productId, { onStaleIfError } = {}) {
    const product = cache
      ? await cache.getOrLoad(productId, () => products.findById(productId), { versionOf: (p) => p.version, onStaleIfError })
      : await products.findById(productId);
    if (!product?.published) throw new CatalogError('NOT_FOUND', `product ${productId} not found`);
    return product;
  }

  /** Admin reads bypass the cache: the editor must see what is in the database (If-Match versions). */
  async function getProductForAdmin(productId) {
    const product = await products.findById(productId);
    if (!product) throw new CatalogError('NOT_FOUND', `product ${productId} not found`);
    return product;
  }

  /** Part 36.3: the cursor is bound to the category it was made for (shared codec). Until Part 36 the cursor
   *  was the last product id itself, for any category: those are still read, as before, during the change. */
  async function listPublished({ category, cursor, limit }) {
    const query = { category };
    const afterId = cursor ? cursors.decode(cursor, query, { acceptLegacy: true })[0] : undefined;
    const page = await products.listPublished({ category, afterId, limit: limit + 1 });
    const hasMore = page.length > limit;
    const data = hasMore ? page.slice(0, limit) : page;
    if (!hasMore) return { data, nextCursor: null };
    // Part 36.6: 'legacy' = the last id itself, which a Part 35 pod can read (see CURSOR_FORMAT)
    return { data, nextCursor: cursorFormat === 'legacy' ? data.at(-1)._id : cursors.encode([data.at(-1)._id], query) };
  }

  /** Price lookup used by order-service at checkout (the only sync dependency, Part 4.5).
   *  Deliberately NOT cached (Part 21.7): the price a customer pays comes from the source of truth. */
  async function getPricesForSkus(skus) {
    const wanted = new Set(skus);
    const docs = await products.findPublishedBySkus(skus);
    return docs.flatMap((p) => p.variants
      .filter((v) => wanted.has(v.sku))
      .map((v) => ({
        sku: v.sku,
        productId: p._id,
        name: v.label ? `${p.name} (${v.label})` : p.name,
        priceMinor: v.priceMinor,
        currency: v.currency,
      })));
  }

  return {
    createProduct, updateProduct, publishProduct,
    getPublishedProduct, getProductForAdmin, listPublished, getPricesForSkus,
  };
}
