/**
 * Delivery log port — in-memory for Part 9.
 * ⚠ Loses state on restart: a redelivered message after a restart is sent again.
 * notification_db (MongoDB, unique index on notificationId) replaces this later;
 * the port stays the same.
 */
export function createInMemoryDeliveryLog() {
  const rows = new Map();
  return {
    async find(notificationId) { return rows.get(notificationId) ?? null; },
    async markSent(notificationId, meta) { rows.set(notificationId, { status: 'SENT', ...meta }); },
    get size() { return rows.size; },
  };
}
