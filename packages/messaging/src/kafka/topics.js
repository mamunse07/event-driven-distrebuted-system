/**
 * Runtime form of the `topics` section of docs/architecture/catalog.yaml
 * (a test keeps them in sync, like QUEUES for RabbitMQ).
 */
const DAY_MS = 86_400_000;
const topic = (partitions, retentionDays) => ({ partitions, replicationFactor: 3, minInsyncReplicas: 2, retentionDays });

export const TOPICS = {
  'auth.user-events.v1': topic(3, 7),
  'catalog.product-events.v1': topic(6, 30),
  'ordering.order-events.v1': topic(12, 30),
  'inventory.reservation-events.v1': topic(12, 7),
  'inventory.stock-events.v1': topic(12, 7),
  'payments.payment-events.v1': topic(12, 30),
  'notification.delivery-events.v1': topic(3, 7),
};

/**
 * Create missing topics. Production topics come from IaC (Part 34); this is for dev, CI and tests.
 * Existing topics are left alone — partitions can only grow, and growing them moves keys (Part 11.7).
 *
 * @param {object} admin  connected KafkaJS-style admin client
 * @param {{ names?: string[], replicationFactor?: number }} options
 *   replicationFactor override: a single-broker dev cluster cannot hold 3 replicas.
 */
export async function ensureTopics(admin, { names = Object.keys(TOPICS), replicationFactor } = {}) {
  const existing = new Set(await admin.listTopics());
  const missing = names.filter((n) => !existing.has(n));
  if (missing.length === 0) return [];
  await admin.createTopics({
    topics: missing.map((name) => {
      const t = TOPICS[name];
      if (!t) throw new Error(`unknown topic ${name} — declare it in the catalog first`);
      const rf = replicationFactor ?? t.replicationFactor;
      return {
        topic: name,
        numPartitions: t.partitions,
        replicationFactor: rf,
        configEntries: [
          { name: 'retention.ms', value: String(t.retentionDays * DAY_MS) },
          { name: 'min.insync.replicas', value: String(Math.min(t.minInsyncReplicas, rf)) },
          { name: 'cleanup.policy', value: 'delete' },
        ],
      };
    }),
  });
  return missing;
}
