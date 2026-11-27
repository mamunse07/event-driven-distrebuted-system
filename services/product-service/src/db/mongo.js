import { MongoClient } from 'mongodb';

/** MongoDB connection + indexes + a transaction runner for the outbox. */
export async function connectMongo({ url, dbName, appName }) {
  const client = new MongoClient(url, {
    appName,                        // visible in MongoDB logs / currentOp
    maxPoolSize: 20,
    serverSelectionTimeoutMS: 3_000,
    retryWrites: true,
  });
  await client.connect();
  const db = client.db(dbName);

  await db.collection('products').createIndexes([
    // SKU is globally unique across ALL products (multikey unique index)
    { key: { 'variants.sku': 1 }, name: 'variants_sku_unique', unique: true },
    // Browse: published products in a category, keyset-paginated by _id
    { key: { published: 1, categoryPath: 1, _id: 1 }, name: 'published_category_id' },
  ]);
  await db.collection('outbox').createIndex(
    { createdAt: 1 },
    { name: 'unpublished_by_created', partialFilterExpression: { publishedAt: { $exists: false } } },
  );

  /**
   * Runs fn(session) in a multi-document transaction. REQUIRES a replica set.
   * withTransaction RETRIES fn on transient errors — fn must not have side effects outside the DB.
   */
  async function runInTransaction(fn) {
    return client.withSession((session) => session.withTransaction(() => fn(session), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    }));
  }

  return {
    client,
    db,
    runInTransaction,
    ping: () => db.command({ ping: 1 }),
    close: () => client.close(),
  };
}
