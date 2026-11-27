import { Router } from 'express';
import { authenticate, requireRole, requireScope } from '@shopflow/service-kit';

/** Public reads are unauthenticated; /admin requires an admin token; /internal a service token with a scope. */
export function productRoutes(controller, auth) {
  const router = Router();

  router.get('/products', controller.list);
  router.get('/products/:productId', controller.get);

  // Part 23.5: service-to-service only. Not in the gateway's route table; the token proves WHICH service calls.
  router.get('/internal/prices', authenticate(auth), requireScope('catalog.prices:read'), controller.prices);

  router.use('/admin', authenticate(auth), requireRole('admin'));
  router.get('/admin/products/:productId', controller.adminGet);
  router.post('/admin/products', controller.create);
  router.patch('/admin/products/:productId', controller.update);
  router.post('/admin/products/:productId/publish', controller.publish);

  return router;
}
