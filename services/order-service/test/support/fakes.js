/**
 * In-memory adapters for unit tests of the application layer.
 * They implement the same ports as the PostgreSQL adapters — that's the point of ports.
 */
export function createFakes({ prices = {} } = {}) {
  const orders = new Map();
  const keys = new Map();
  const outboxMessages = [];
  const timelineEntries = [];
  let seq = 0;

  return {
    outboxMessages,
    timelineEntries,
    orders,
    deps: {
      catalog: {
        calls: 0,
        async getPricesForSkus(skus) {
          this.calls += 1;
          return new Map(skus.filter((s) => prices[s]).map((s) => [s, prices[s]]));
        },
      },
      unitOfWork: async (work) => work({ fakeTx: true }),
      orders: {
        async insert(tx, order) { orders.set(order.id, order); },
        async findById(id) { return orders.get(id) ?? null; },
        async listByCustomer() { return []; },
      },
      idempotency: {
        async find(customerId, key) { return keys.get(`${customerId}:${key}`) ?? null; },
        async claim(tx, { customerId, key, requestHash, orderId }) {
          const k = `${customerId}:${key}`;
          if (keys.has(k)) return false;
          keys.set(k, { requestHash, orderId });
          return true;
        },
      },
      outbox: { async add(tx, messages) { outboxMessages.push(...messages); } },
      timeline: { async append(tx, entries) { timelineEntries.push(...entries); } },
      clock: { now: () => new Date('2026-10-07T10:00:00.000Z') },
      ids: { orderId: () => `ord_test_${++seq}`, messageId: () => `00000000-0000-7000-8000-${String(++seq).padStart(12, '0')}` },
    },
  };
}
