import { NotFound } from './errors.js';

/** Use case: read one order. Ownership check prevents BOLA (Part 4.6). */
export function makeGetOrder({ orders }) {
  return async function getOrder({ orderId, principal }) {
    const order = await orders.findById(orderId);
    const allowed = order && (order.customerId === principal.subject || principal.roles.includes('admin'));
    // 404, not 403: never reveal that someone else's order exists
    if (!allowed) throw NotFound(`order ${orderId}`);
    return order;
  };
}
