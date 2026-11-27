import { ordersPlaced } from '../metrics/checkout-metrics.js';
import { Router } from 'express';
import { HttpError, requireRole } from '@shopflow/service-kit';
import { rateLimit } from '@shopflow/cache';
import { PlaceOrderBody, ListOrdersQuery, IdempotencyKeyHeader } from './schemas.js';
import { presentOrder } from './presenters.js';
import { markDeprecated } from './deprecations.js';

function parse(schema, value, where) {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, 'VALIDATION_FAILED', `invalid ${where}`, {
      errors: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return result.data;
}

/** Controllers: translate HTTP ⇄ use case. No business logic, no SQL. */
export function orderRoutes({ placeOrder, getOrder, listMyOrders, getOrderTimeline }, { checkoutLimiter = null } = {}) {
  const router = Router();
  const limitCheckouts = checkoutLimiter
    ? rateLimit({ limiter: checkoutLimiter, keyOf: (req) => req.principal.subject, policy: 'checkout' })   // per customer, after auth
    : (req, res, next) => next();

  router.post('/orders', requireRole('customer'), limitCheckouts, async (req, res) => {
    const idempotencyKey = parse(IdempotencyKeyHeader, req.get('idempotency-key'), 'Idempotency-Key header');
    const request = parse(PlaceOrderBody, req.body, 'request body');

    const { order, replayed } = await placeOrder({
      customerId: req.principal.subject,     // identity from the verified token, never the body
      idempotencyKey,
      request,
      context: req.context,
      contactEmail: req.principal.email,     // optional OIDC claim; only used for notifications
    });

    // Part 36.5: ordering without the total the customer saw is deprecated (flag rollout: Part 35.6)
    if (request.expectedTotalAmount === undefined) markDeprecated(res, 'order-without-expected-total');
    if (replayed) res.set('idempotent-replayed', 'true');
    else ordersPlaced().inc();                         // Part 30.1: denominator of the completion SLI
    res.status(202).location(`/orders/${order.id}`).json(presentOrder(order));
  });

  router.get('/orders', requireRole('customer'), async (req, res) => {
    const { limit, cursor, status, sort } = parse(ListOrdersQuery, req.query, 'query');
    const page = await listMyOrders({ principal: req.principal, limit, cursor, status, sort });
    res.json({ data: page.data.map(presentOrder), nextCursor: page.nextCursor });
  });

  router.get('/orders/:orderId', requireRole('customer', 'admin'), async (req, res) => {
    const order = await getOrder({ orderId: req.params.orderId, principal: req.principal });
    res.json(presentOrder(order));
  });

  // Part 19.4: the order's history — a read model kept in the same transaction as every change
  router.get('/orders/:orderId/timeline', requireRole('customer', 'admin'), async (req, res) => {
    res.json(await getOrderTimeline({ orderId: req.params.orderId, principal: req.principal }));
  });

  return router;
}
