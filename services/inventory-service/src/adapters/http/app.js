import express from 'express';
import helmet from 'helmet';
import { requestContext, authenticate, HttpError } from '@shopflow/service-kit';
import { errorHandler } from './middleware/error-handler.js';
import { inventoryRoutes } from './routes.js';

export function createHttpApp({ logger, auth, useCases, readiness }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(express.json({ limit: '16kb' }));
  app.use(requestContext({ logger }));

  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (req, res) => {
    const { ready, checks } = await readiness();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  app.use(authenticate(auth));
  app.use(inventoryRoutes(useCases));
  app.use((req, res, next) => next(new HttpError(404, 'NOT_FOUND', `no route for ${req.method} ${req.path}`)));
  app.use(errorHandler());
  return app;
}
