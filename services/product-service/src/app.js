import express from 'express';
import helmet from 'helmet';
import { requestContext, createErrorHandler, HttpError } from '@shopflow/service-kit';
import { CatalogError } from './services/errors.js';
import { createProductController } from './controllers/product.controller.js';
import { productRoutes } from './routes/product.routes.js';

const STATUS_BY_CODE = {
  NOT_FOUND: 404,
  SKU_ALREADY_EXISTS: 409,
  VERSION_CONFLICT: 412,   // If-Match did not match: Precondition Failed
};

const MONGO_UNAVAILABLE = new Set(['MongoServerSelectionError', 'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoTopologyClosedError']);

export function createHttpApp({ logger, auth, productService, readiness }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(express.json({ limit: '256kb' }));
  app.use(requestContext({ logger }));

  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (req, res) => {
    const { ready, checks } = await readiness();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  app.use(productRoutes(createProductController(productService), auth));
  app.use((req, res, next) => next(new HttpError(404, 'NOT_FOUND', `no route for ${req.method} ${req.path}`)));
  // Part 25.4: "the database is unreachable" is a dependency outage (503, retry later), not our bug (500)
  app.use((err, req, res, next) => next(MONGO_UNAVAILABLE.has(err?.name)
    ? new HttpError(503, 'DATABASE_UNAVAILABLE', 'the catalogue is temporarily unavailable')
    : err));
  app.use(createErrorHandler({ knownErrors: [CatalogError], statusByCode: STATUS_BY_CODE }));
  return app;
}
