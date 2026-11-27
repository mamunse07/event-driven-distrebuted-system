import { createOutboxPublisher, createBrokerTransports, purgePublishedOutbox, outboxBacklog } from './publisher.js';
import { createPublisher } from '../rabbitmq/publisher.js';
import { createEventProducer } from '../kafka/producer.js';
import { gauge } from '@shopflow/observability';

/*
 * Part 29.4: the outbox as metrics, read at scrape time (Part 27.1 made outboxBacklog() an index-only query).
 * Alert on AGE, not size: a backlog of 5 000 that drains in 2 s is fine; 3 messages stuck for 5 min are not.
 */
const observed = [];
let snapshot = null;                       // one read of every observed outbox per scrape (prom-client reads gauges in parallel)
async function readAll() {
  if (!snapshot || Date.now() - snapshot.at > 500) {
    snapshot = {
      at: Date.now(),
      values: Promise.all(observed.map(async (o) => ({ o, b: await outboxBacklog(o.pool).catch(() => null) }))),
    };
  }
  return snapshot.values;
}
function outboxGauge(name, help, value) {
  gauge({
    name, help, labelNames: ['outbox'],
    async collect() {
      this.reset();                                       // a failed read must not repeat an old value
      for (const { o, b } of await readAll()) if (b) this.set({ outbox: o.service }, value(b, o));
    },
  });
}
function observeOutbox(pool, service, publisher) {
  observed.push({ pool, service, publisher });
  if (observed.length > 1) return;
  outboxGauge('outbox_pending_messages', 'Outbox rows not yet published', (b) => b.pending);
  outboxGauge('outbox_oldest_pending_age_seconds', 'Age of the oldest unpublished outbox row', (b) => b.oldestPendingMs / 1000);
  outboxGauge('outbox_parked_messages', 'Outbox rows parked after a permanent error', (b) => b.parked);
  outboxGauge('outbox_publisher_leader', '1 if this replica won the last leadership attempt', (b, o) => (o.publisher.stats.leader ? 1 : 0));
}

/**
 * Everything a PostgreSQL service's worker needs to drain its outbox (Part 17), as runners:
 *   kafka-producer (if kafka) → outbox-publisher → outbox-purge (hourly, keeps `retentionDays`)
 * Start in this order, stop in reverse: the publisher stops BEFORE the producer it uses.
 * A service that only publishes events passes no rabbit, and vice versa.
 */
export function createOutboxRunners({ pool, service, rabbit, kafka, logger, retentionDays = 7, ...publisherOptions }) {
  const kafkaProducer = kafka ? createEventProducer({ kafka, logger }) : null;
  const rabbitPublisher = rabbit ? createPublisher({ rabbit, logger }) : null;
  const publisher = createOutboxPublisher({
    pool, service, logger, transports: createBrokerTransports({ rabbitPublisher, kafkaProducer }), ...publisherOptions,
  });

  observeOutbox(pool, service, publisher);

  let purgeTimer = null;
  const purge = {
    name: 'outbox-purge',
    async start() {
      purgeTimer = setInterval(async () => {
        try {
          const deleted = await purgePublishedOutbox(pool, { olderThan: new Date(Date.now() - retentionDays * 86_400_000) });
          if (deleted > 0) logger.info({ deleted }, 'published outbox rows purged');
        } catch (err) {
          logger.warn({ err: err.message }, 'outbox purge failed — next run in 1 h');
        }
      }, 60 * 60_000);
      purgeTimer.unref();
    },
    async stop() { clearInterval(purgeTimer); },
  };

  return {
    publisher,
    runners: [...(kafkaProducer ? [kafkaProducer] : []), publisher, purge],
    /** For /health/ready and metrics: backlog + whether this replica is the active publisher. */
    async health() { return { ...(await outboxBacklog(pool)), leader: publisher.stats.leader, transientErrors: publisher.stats.transientErrors }; },
  };
}
