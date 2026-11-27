import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { connectMongo } from '../../src/db/mongo.js';
import { createProductRepository } from '../../src/repositories/product.repository.js';
import { createOutboxRepository } from '../../src/repositories/outbox.repository.js';
import { createProductService } from '../../src/services/product.service.js';

/*
 * Real MongoDB (replica set required for transactions):
 *   docker compose -f infrastructure/docker/compose.yaml up -d mongo
 *   MONGO_URL="mongodb://localhost:27017/?directConnection=true" npm test -w services/product-service
 */
const MONGO_URL = process.env.MONGO_URL;

describe.skipIf(!MONGO_URL)('product-service on real MongoDB', () => {
  let mongo;
  let service;
  let seq = 0;
  const ctx = { context: { requestId: 'r', correlationId: 'c' } };
  const variant = (sku) => ({ sku, attributes: {}, priceMinor: 1000, currency: 'EUR' });

  beforeAll(async () => {
    mongo = await connectMongo({ url: MONGO_URL, dbName: `product_test_${process.pid}`, appName: 'test' });
    service = createProductService({
      products: createProductRepository(mongo.db),
      outbox: createOutboxRepository(mongo.db),
      runInTransaction: mongo.runInTransaction,
      clock: { now: () => new Date() },
      ids: { productId: () => `prd_${Date.now()}_${++seq}`, messageId: () => `msg_${Date.now()}_${++seq}` },
    });
  });

  afterAll(async () => {
    await mongo?.db.dropDatabase();
    await mongo?.close();
  });

  it('commits the product and its outbox message atomically', async () => {
    const p = await service.createProduct({ name: 'A', categoryPath: ['x'], variants: [variant('ATOMIC-1')] }, ctx);
    expect(await mongo.db.collection('outbox').countDocuments({ 'envelope.aggregateId': p._id })).toBe(1);
  });

  it('rolls back both when the unique SKU index rejects the insert', async () => {
    await expect(service.createProduct({ name: 'B', categoryPath: ['x'], variants: [variant('ATOMIC-1')] }, ctx))
      .rejects.toMatchObject({ code: 'SKU_ALREADY_EXISTS' });
    expect(await mongo.db.collection('outbox').countDocuments({ 'envelope.payload.name': 'B' })).toBe(0);
  });
});
