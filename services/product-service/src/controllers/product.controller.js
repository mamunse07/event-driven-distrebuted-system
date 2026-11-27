import { HttpError } from '@shopflow/service-kit';
import { CreateProductBody, UpdateProductBody, ListQuery, PricesQuery } from '../schemas.js';

function parse(schema, value, where) {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, 'VALIDATION_FAILED', `invalid ${where}`, {
      errors: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return result.data;
}

/** Optimistic concurrency over HTTP: the client must send the version it edited (If-Match). */
function expectedVersion(req) {
  const header = req.get('if-match');
  if (!header) throw new HttpError(428, 'PRECONDITION_REQUIRED', 'If-Match header with the product version is required');
  const version = Number(header.replaceAll('"', ''));
  if (!Number.isInteger(version)) throw new HttpError(400, 'VALIDATION_FAILED', 'If-Match must be "<version>"');
  return version;
}

const present = (p, { admin = false } = {}) => ({
  id: p._id,
  name: p.name,
  description: p.description,
  categoryPath: p.categoryPath,
  variants: p.variants.map(({ sku, label, attributes, priceMinor, currency }) => ({ sku, label, attributes, priceMinor, currency })),
  ...(admin ? { published: p.published, version: p.version } : {}),
});

export function createProductController(service) {
  return {
    async list(req, res) {
      const query = parse(ListQuery, req.query, 'query');
      const page = await service.listPublished(query);
      res.set('cache-control', 'public, max-age=30');
      res.json({ data: page.data.map((p) => present(p)), nextCursor: page.nextCursor });
    },

    /** Internal (Part 23.5): checkout prices for order-service, behind a service token. Never cached. */
    async prices(req, res) {
      const { skus } = parse(PricesQuery, req.query, 'query');
      res.set('cache-control', 'no-store');
      res.json({ data: await service.getPricesForSkus(skus.split(',').filter(Boolean).slice(0, 50)) });
    },

    async get(req, res) {
      let degraded = false;
      const product = await service.getPublishedProduct(req.params.productId, { onStaleIfError: () => { degraded = true; } });
      if (degraded) {
        // Part 25.4: an answer from a copy while MongoDB is down — say so, and let nobody cache it
        res.set('x-shopflow-degraded', 'stale-catalog').set('cache-control', 'no-store');
        req.log?.warn({ productId: req.params.productId }, 'served stale product (source unavailable)');
      } else {
        res.set('cache-control', 'public, max-age=30');
      }
      res.json(present(product));
    },

    async adminGet(req, res) {
      const product = await service.getProductForAdmin(req.params.productId);
      res.set('etag', `"${product.version}"`).json(present(product, { admin: true }));
    },

    async create(req, res) {
      const body = parse(CreateProductBody, req.body, 'request body');
      const product = await service.createProduct(body, { context: req.context });
      res.status(201).location(`/admin/products/${product._id}`)
        .set('etag', `"${product.version}"`).json(present(product, { admin: true }));
    },

    async update(req, res) {
      const body = parse(UpdateProductBody, req.body, 'request body');
      const product = await service.updateProduct(req.params.productId, expectedVersion(req), body, { context: req.context });
      res.set('etag', `"${product.version}"`).json(present(product, { admin: true }));
    },

    async publish(req, res) {
      const product = await service.publishProduct(req.params.productId, expectedVersion(req), { context: req.context });
      res.set('etag', `"${product.version}"`).json(present(product, { admin: true }));
    },
  };
}
