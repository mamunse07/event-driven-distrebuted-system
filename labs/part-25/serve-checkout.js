#!/usr/bin/env node
/**
 * Part 25 lab D helper — the REAL order-service (HTTP app, container, PostgreSQL) with a fake
 * product-service, on a fixed port, for an external load generator (k6, load/k6/checkout.js).
 * Writes 200 customer tokens to $TOKENS_FILE. Stops (and drops its database) on SIGINT/SIGTERM.
 *
 *   PORT=3100 TOKENS_FILE=/tmp/tokens.json MAX_IN_FLIGHT=64 node labs/part-25/serve-checkout.js
 */
import pg from 'pg';
import express from 'express';
import { writeFile } from 'node:fs/promises';
import { loadConfig } from '../../services/order-service/src/config.js';
import { buildContainer } from '../../services/order-service/src/container.js';
import { createHttpApp } from '../../services/order-service/src/adapters/http/app.js';
import { migrate } from '../../services/order-service/src/adapters/persistence/migrate.js';
import { createTestAuth, ISSUER, AUDIENCE } from '../../services/order-service/test/support/test-auth.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `load_lab_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return quiet; } };
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${DB}`);
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
await migrate(DATABASE_URL, quiet);

const product = express();
product.get('/internal/prices', (req, res) => res.json({ data: String(req.query.skus).split(',').map((sku) => ({ sku, name: sku, priceMinor: 1999, currency: 'EUR' })) }));
const productServer = await new Promise((r) => { const s = product.listen(0, '127.0.0.1', () => r(s)); });

const auth = await createTestAuth();
const config = loadConfig({
  ...process.env, NODE_ENV: 'test', DATABASE_URL, PRODUCT_SERVICE_URL: `http://127.0.0.1:${productServer.address().port}`,
  JWT_ISSUER: ISSUER, JWT_AUDIENCE: AUDIENCE, JWKS_URL: 'http://unused.local/jwks', SHUTDOWN_DRAIN_MS: '0',
});
const c = buildContainer(config, { logger: quiet, jwks: auth.jwks });
const app = createHttpApp({
  ...c,
  overload: { maxInFlight: config.MAX_IN_FLIGHT, maxEventLoopDelayMs: config.MAX_EVENT_LOOP_DELAY_MS },
  requestTimeout: { defaultMs: config.REQUEST_DEFAULT_TIMEOUT_MS, maxMs: config.REQUEST_MAX_TIMEOUT_MS },
});
const server = await new Promise((r) => { const s = app.listen(Number(process.env.PORT ?? 3100), '127.0.0.1', () => r(s)); });
const tokens = await Promise.all(Array.from({ length: 200 }, (_, i) => auth.token({ sub: `usr_load_${i}`, expiresIn: '1h' })));
await writeFile(process.env.TOKENS_FILE ?? '/tmp/tokens.json', JSON.stringify(tokens));
console.log(`order-service on :${server.address().port}  MAX_IN_FLIGHT=${config.MAX_IN_FLIGHT}  MAX_EVENT_LOOP_DELAY_MS=${config.MAX_EVENT_LOOP_DELAY_MS}  pool=${config.DATABASE_POOL_MAX}`);

async function stop() {
  server.closeAllConnections(); server.close();
  productServer.close();
  await c.catalog.close();
  await c.pool.end();
  await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
  await admin.end();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
