/**
 * ShopFlow RabbitMQ topology — the runtime form of the `commands` section of
 * docs/architecture/catalog.yaml (a test keeps the two in sync).
 *
 * Every work queue is:
 *   - a QUORUM queue (replicated, Raft; RabbitMQ 4.x has no classic mirrored queues),
 *   - durable,
 *   - dead-lettered to `shopflow.dlx` with routing key = queue name → `<queue>.dlq`.
 */
export const EXCHANGES = {
  commands: { name: 'shopflow.commands', type: 'direct' },
  notifications: { name: 'shopflow.notifications', type: 'topic' },
  deadLetter: { name: 'shopflow.dlx', type: 'direct' },
  retry: { name: 'shopflow.retry', type: 'direct' },          // delayed retries + DLQ replay (Part 10)
};

const queue = (name, exchange, routingKeys) => ({ name, exchange, routingKeys, deadLetterQueue: `${name}.dlq` });

export const QUEUES = {
  inventoryReserve: queue('inventory-service.reserve', EXCHANGES.commands.name, ['inventory.reserve']),
  inventoryRelease: queue('inventory-service.release', EXCHANGES.commands.name, ['inventory.release']),
  inventoryCommit: queue('inventory-service.commit', EXCHANGES.commands.name, ['inventory.commit']),
  paymentProcess: queue('payment-service.process', EXCHANGES.commands.name, ['payment.process']),
  paymentRefund: queue('payment-service.refund', EXCHANGES.commands.name, ['payment.refund']),
  notificationEmail: queue('notification-service.email', EXCHANGES.notifications.name, ['notification.email.*']),
  notificationSms: queue('notification-service.sms', EXCHANGES.notifications.name, ['notification.sms.*']),
};

const QUORUM = { 'x-queue-type': 'quorum' };
/**
 * Part 10 correction: quorum queues dead-letter AT-MOST-ONCE by default — a message being
 * moved to the DLX can be lost on a leader change. at-least-once dead-lettering needs
 * overflow=reject-publish. Arguments are immutable: queues declared in Part 9 must be
 * deleted and re-declared (dev: `docker compose down -v`; production: a policy, see Part 10.1).
 */
const RELIABLE_DEAD_LETTERING = { 'x-dead-letter-strategy': 'at-least-once', 'x-overflow': 'reject-publish' };

/** Idempotent: asserting an existing exchange/queue with the SAME arguments is a no-op. */
export async function assertExchanges(channel, exchanges = Object.values(EXCHANGES)) {
  for (const { name, type } of exchanges) {
    await channel.assertExchange(name, type, { durable: true });
  }
}

/** A consumer asserts the queue it OWNS (R6): queue + its DLQ + bindings. */
export async function assertWorkQueue(channel, q) {
  await channel.assertExchange(EXCHANGES.deadLetter.name, EXCHANGES.deadLetter.type, { durable: true });
  await channel.assertExchange(q.exchange, q.exchange === EXCHANGES.notifications.name ? 'topic' : 'direct', { durable: true });

  await channel.assertQueue(q.deadLetterQueue, { durable: true, arguments: QUORUM });
  await channel.bindQueue(q.deadLetterQueue, EXCHANGES.deadLetter.name, q.name);

  await channel.assertQueue(q.name, {
    durable: true,
    deadLetterExchange: EXCHANGES.deadLetter.name,
    deadLetterRoutingKey: q.name,
    arguments: { ...QUORUM, ...RELIABLE_DEAD_LETTERING },
  });
  for (const key of q.routingKeys) await channel.bindQueue(q.name, q.exchange, key);
  // Way back from the retry wait queues (and from DLQ replay): shopflow.retry, routing key = queue name.
  // A queue-specific key means a retried message reaches ONLY this queue, never every queue
  // bound to the original (topic) exchange.
  await channel.assertExchange(EXCHANGES.retry.name, EXCHANGES.retry.type, { durable: true });
  await channel.bindQueue(q.name, EXCHANGES.retry.name, q.name);
}

/**
 * One wait queue per retry number: <queue>.retry.<n>. A message sits there for its
 * per-message TTL (`expiration`), then is dead-lettered back to shopflow.retry → <queue>.
 * The wait queues have NO consumers.
 */
export async function assertRetryQueues(channel, q, policy) {
  await channel.assertExchange(EXCHANGES.retry.name, EXCHANGES.retry.type, { durable: true });
  for (let retry = 1; retry <= policy.maxRetries; retry += 1) {
    const name = policy.waitQueue(q.name, retry);
    await channel.assertQueue(name, {
      durable: true,
      deadLetterExchange: EXCHANGES.retry.name,
      deadLetterRoutingKey: q.name,
      arguments: { ...QUORUM, ...RELIABLE_DEAD_LETTERING },
    });
    await channel.bindQueue(name, EXCHANGES.retry.name, name);
  }
}
