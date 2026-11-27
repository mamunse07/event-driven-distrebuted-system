import express from 'express';
import helmet from 'helmet';
import { requestContext } from '@shopflow/service-kit';
import { InvalidQueryError } from '../../application/search-products.js';

/**
 * search-service API (Part 19.3) — public, read-only, cacheable. No JWT: the catalogue is public.
 * `Cache-Control: max-age=30`: the read model is eventually consistent anyway (seconds behind the
 * write side), so letting a CDN or browser keep an answer for 30 s changes the guarantee very little.
 */
export function createHttpApp({ logger, searchProducts, readiness }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(requestContext({ logger }));
  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (req, res) => {
    const ok = await readiness();
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'not_ready' });
  });
  app.get('/search', async (req, res, next) => {
    try {
      const result = await searchProducts(req.query);
      res.set('cache-control', 'public, max-age=30').json(result);
    } catch (err) {
      if (err instanceof InvalidQueryError) return res.status(400).type('application/problem+json').json({ title: 'INVALID_QUERY', status: 400, detail: err.message });
      return next(err);
    }
  });
  app.use((req, res) => res.status(404).json({ title: 'NOT_FOUND', status: 404 }));
  app.use((err, req, res, _next) => { logger.error({ err: err.message }, 'search failed'); res.status(500).json({ title: 'INTERNAL', status: 500 }); });
  return app;
}
