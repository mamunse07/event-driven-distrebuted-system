import { NotFound } from './errors.js';

/** Query: the history of one order (Part 19.4). Same ownership rule as getOrder (BOLA → 404). */
export function makeGetOrderTimeline({ orders, timeline }) {
  return async function getOrderTimeline({ orderId, principal }) {
    const order = await orders.findById(orderId);
    const allowed = order && (order.customerId === principal.subject || principal.roles.includes('admin'));
    if (!allowed) throw NotFound(`order ${orderId}`);
    return { orderId, status: order.status, entries: await timeline.listByOrder(orderId) };
  };
}
