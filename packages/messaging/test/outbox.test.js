// Part 17 — the outbox publisher against REAL PostgreSQL. Transports are fakes that record what
// was "sent", so order, duplicates and failures can be asserted exactly. The last block runs the
// real brokers (RabbitMQ emulator + Kafka) when KAFKA_BROKERS is set.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createOutboxPublisher, createBrokerTransports, OUTBOX_PUBLISHER_DDL, outboxBacklog, purgePublishedOutbox,
  requeueParkedOutbox, UnroutableMessageError, createEvent, createCommand, toOutboxMessage,
  createRabbitConnection, createPublisher, assertWorkQueue, QUEUES, createKafka, createEventProducer, createEventConsumer,
} from '../src/index.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB = `outbox_test_${process.pid}`;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let admin;
let pool;
const running = [];

const BASE_DDL = `
CREATE TABLE outbox (
  id UUID PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('event', 'command')), destination TEXT NOT NULL,
  routing_key TEXT NOT NULL, message_type TEXT NOT NULL, envelope JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ);
CREATE INDEX outbox_unpublished_idx ON outbox (created_at) WHERE published_at IS NULL;`;

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB}`);
  pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`), max: 10 });
  pool.on('error', () => {});
  await pool.query(BASE_DDL);
  await pool.query(OUTBOX_PUBLISHER_DDL);                 // exactly what the services' 003 migrations run
});
beforeEach(async () => { await pool.query('TRUNCATE outbox'); });
afterEach(async () => { while (running.length) await running.pop().stop(); });
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin.end();
});

// ---------------------------------------------------------------- helpers
async function insert(n, { kind = 'event', key = 'ord_1', prefix = 'm' } = {}) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const id = randomUUID();
    ids.push(id);
    await pool.query(
      `INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope) VALUES ($1, $2, 'dest', $3, $4, $5)`,
      [id, kind, key, `${prefix}${i}`, { n: i, label: `${prefix}${i}` }]);
  }
  return ids;
}
function recorder() {
  const sent = [];
  const t = { sent, faults: [] };
  const send = (kind) => async (rows) => {
    for (const [i, r] of rows.entries()) {
      const fault = t.faults.find((f) => f.label === r.envelope.label && f.times > 0);
      if (fault) { fault.times -= 1; throw Object.assign(fault.error, { publishedCount: i }); }   // like the RabbitMQ transport
      sent.push(`${kind}:${r.envelope.label}`);
    }
  };
  t.transports = { event: send('event'), command: send('command') };
  return t;
}
function publisher(transports, opts = {}) {
  const p = createOutboxPublisher({ pool, service: 'test-service', transports, logger: quiet, pollIntervalMs: 50, leaderRetryMs: 50, baseBackoffMs: 20, ...opts });
  running.push(p);
  return p;
}
const waitFor = async (pred, ms = 5_000) => {
  const t = Date.now();
  while (!(await pred())) { if (Date.now() - t > ms) throw new Error('timeout'); await sleep(10); }
};
const pending = async () => (await outboxBacklog(pool)).pending;

// ---------------------------------------------------------------- behaviour
describe('outbox publisher', () => {
  it('publishes in seq order, routes by kind in runs, marks rows published', async () => {
    await insert(3, { prefix: 'e' });
    await insert(2, { kind: 'command', prefix: 'c' });
    await insert(1, { prefix: 'x' });
    const r = recorder();
    await publisher(r.transports).start();
    await waitFor(async () => (await pending()) === 0);
    expect(r.sent).toEqual(['event:e0', 'event:e1', 'event:e2', 'command:c0', 'command:c1', 'event:x0']);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NOT NULL AND attempts = 1');
    expect(rows[0].n).toBe(6);
  });

  it('LISTEN/NOTIFY wakes the publisher at commit, long before the next poll', async () => {
    const r = recorder();
    const p = publisher(r.transports, { pollIntervalMs: 10_000 });
    await p.start();
    await waitFor(() => p.stats.leader);
    await sleep(100);                                      // now idle, waiting up to 10 s
    const t = Date.now();
    await insert(1);
    await waitFor(() => r.sent.length === 1, 2_000);
    expect(Date.now() - t).toBeLessThan(1_000);
  });

  it('session leadership (Part 17/26): one leader per service; when its connection dies, a standby takes over', async () => {
    const a = recorder();
    const b = recorder();
    const pa = publisher(a.transports, { leadership: 'session' });
    const pb = publisher(b.transports, { leadership: 'session' });
    await pa.start();
    await waitFor(() => pa.stats.leader);
    await pb.start();
    await insert(5);
    await waitFor(async () => (await pending()) === 0);
    expect(pb.stats.leader).toBe(false);
    expect([a.sent.length, b.sent.length]).toEqual([5, 0]);

    // kill the leader's session: the advisory lock is released with it
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = hashtext('outbox:test-service')::oid`);
    await waitFor(() => pb.stats.leader);
    await insert(3, { prefix: 'after' });
    await waitFor(async () => (await pending()) === 0);
    expect(b.sent).toEqual(['event:after0', 'event:after1', 'event:after2']);
  });

  it('Part 26: FENCED — every batch runs on the lock session; a new session means a new election', async () => {
    const a = recorder();
    const p = publisher(a.transports, { leadership: 'session' });
    await p.start();
    await waitFor(() => p.stats.leader);
    await insert(30);
    await waitFor(async () => (await pending()) === 0);
    // the session that holds the advisory lock is the one that ran the publishing transactions …
    const { rows: [lock] } = await pool.query(`SELECT a.pid, a.query FROM pg_locks l JOIN pg_stat_activity a USING (pid)
      WHERE l.locktype = 'advisory' AND l.objid = hashtext('outbox:test-service')::oid`);
    expect(lock.query).toMatch(/COMMIT|UPDATE outbox|SELECT id, seq/);
    // (its tcp_keepalives_* / tcp_user_timeout are session settings, invisible to other sessions: the
    //  partition lab, labs/part-26/leader-partition-lab.js, measures their effect instead)
    // a leader that has lost its lock session cannot publish on any other connection
    await admin.query('SELECT pg_terminate_backend($1)', [lock.pid]);
    await insert(2, { prefix: 'x' });
    await waitFor(() => p.stats.leader);                          // re-elected on a NEW session…
    await waitFor(async () => (await pending()) === 0);
    const { rows: [again] } = await pool.query(`SELECT a.pid FROM pg_locks l JOIN pg_stat_activity a USING (pid)
      WHERE l.locktype = 'advisory' AND l.objid = hashtext('outbox:test-service')::oid`);
    expect(again.pid).not.toBe(lock.pid);                         // …and publishing from that one
  });

  it('Part 27 transaction leadership (default): two replicas, every row once, in seq order, batches never overlap', async () => {
    const sent = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const transport = (who) => ({ event: async (rows) => {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(5);
      sent.push(...rows.map((r) => ({ who, label: r.envelope.label })));
      inFlight -= 1;
    } });
    const pa = publisher(transport('a'), { batchSize: 7 });
    const pb = publisher(transport('b'), { batchSize: 7 });
    await pa.start(); await pb.start();
    await insert(60);
    await waitFor(async () => (await pending()) === 0);
    expect(sent.map((x) => x.label)).toEqual(Array.from({ length: 60 }, (_, i) => `m${i}`));   // once each, in order
    expect(maxInFlight).toBe(1);                                                                // the xact lock serialises batches
    const { rows: [l] } = await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
    expect(l.n).toBe(0);                                                                        // nothing outlives a batch
  });

  it('Part 27: a replica whose session dies MID-BATCH loses lock and batch together; the other replica sends it again', async () => {
    let first = true;
    const sent = [];
    const slow = { event: async (rows) => { if (first) { first = false; await sleep(400); } sent.push(...rows.map((r) => r.envelope.label)); } };
    const pa = publisher(slow, { batchSize: 5 });
    await insert(5);
    await pa.start();
    await sleep(100);                                                                           // a is inside its slow send, holding the xact lock
    const { rows: [lock] } = await pool.query("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted");
    await admin.query('SELECT pg_terminate_backend($1)', [lock.pid]);
    const pb = publisher(recorder().transports, { batchSize: 5 });
    await pb.start();
    await waitFor(async () => (await pending()) === 0 && sent.length === 5);
    expect(sent).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);                                      // a's send happened…
    const { rows: [r] } = await pool.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NOT NULL');
    expect(r.n).toBe(5);                                                                        // …but b marked them: at-least-once
  });

  it('a transient error stops the batch AT that row: nothing behind it overtakes, retry with backoff', async () => {
    await insert(4);
    const r = recorder();
    r.faults.push({ label: 'm2', times: 2, error: new Error('broker unavailable') });
    const p = publisher(r.transports);
    await p.start();
    await waitFor(async () => (await pending()) === 0);
    expect(r.sent).toEqual(['event:m0', 'event:m1', 'event:m2', 'event:m3']);
    expect(p.stats.transientErrors).toBe(2);
    const { rows: [m2] } = await pool.query("SELECT attempts FROM outbox WHERE message_type = 'm2'");
    expect(m2.attempts).toBe(3);                            // 2 failures + the success
  });

  it('a PERMANENT error parks only that row; the rest flows; requeue puts it back in line', async () => {
    await insert(3, { kind: 'command' });
    const r = recorder();
    r.faults.push({ label: 'm1', times: 1, error: new UnroutableMessageError('shopflow.commands', 'nowhere') });
    await publisher(r.transports).start();
    await waitFor(async () => (await pending()) === 0);
    expect(r.sent).toEqual(['command:m0', 'command:m2']);
    expect(await outboxBacklog(pool)).toMatchObject({ pending: 0, parked: 1 });
    const { rows: [parked] } = await pool.query('SELECT id, last_error FROM outbox WHERE failed_at IS NOT NULL');
    expect(parked.last_error).toMatch(/no queue is bound/);

    expect(await requeueParkedOutbox(pool, [parked.id])).toBe(1);   // after the binding was fixed
    await waitFor(() => r.sent.length === 3);
    expect(r.sent.at(-1)).toBe('command:m1');
  });

  it('crash after sending, before marking: the batch is sent AGAIN — duplicates, never loss', async () => {
    await insert(3);
    const r = recorder();
    let crashed = false;
    const transports = {
      event: async (rows) => {
        await r.transports.event(rows);
        if (!crashed) { crashed = true; throw new Error('process killed before COMMIT'); }
      },
    };
    await publisher(transports).start();
    await waitFor(async () => (await pending()) === 0);
    expect(r.sent).toEqual(['event:m0', 'event:m1', 'event:m2', 'event:m0', 'event:m1', 'event:m2']);
  });

  it('purge deletes only published rows older than the retention; backlog reports age', async () => {
    await insert(2);
    expect((await outboxBacklog(pool)).oldestPendingMs).toBeGreaterThanOrEqual(0);
    await pool.query("UPDATE outbox SET published_at = now() - interval '8 days' WHERE message_type = 'm0'");
    expect(await purgePublishedOutbox(pool, { olderThan: new Date(Date.now() - 7 * 86_400_000) })).toBe(1);
    expect(await outboxBacklog(pool)).toMatchObject({ pending: 1, parked: 0 });
  });
});

// ---------------------------------------------------------------- real brokers
const BROKERS = process.env.KAFKA_BROKERS?.split(',');
describe.skipIf(!BROKERS)('outbox publisher → RabbitMQ emulator + Kafka', { timeout: 60_000 }, () => {
  it('commands reach their queue, events reach their topic, in order', async () => {
    const amqp = await import('@onify/fake-amqplib');
    amqp.resetMock();
    const rabbit = createRabbitConnection({ url: 'amqp://localhost/outbox-test', connect: amqp.connect, name: 'outbox-test', logger: quiet });
    const rabbitPublisher = createPublisher({ rabbit, logger: quiet });
    await rabbit.start();
    const ch = await (await amqp.connect('amqp://localhost/outbox-test')).createChannel();
    await assertWorkQueue(ch, QUEUES.inventoryReserve);

    const kafka = createKafka({ brokers: BROKERS, clientId: 'outbox-test', logger: quiet });
    const kafkaAdmin = kafka.admin();
    await kafkaAdmin.connect();
    const topic = `test.outbox-${Date.now()}.v1`;
    await kafkaAdmin.createTopics({ topics: [{ topic, numPartitions: 3, replicationFactor: Math.min(3, BROKERS.length) }] });
    const producer = createEventProducer({ kafka, logger: quiet });
    await producer.start();

    for (let n = 1; n <= 5; n += 1) {
      const e = toOutboxMessage(createEvent({ id: randomUUID(), type: 'OrderCreated', occurredAt: new Date().toISOString(), producer: 'order-service', aggregateType: 'Order', aggregateId: 'ord_1', correlationId: 'c', payload: { orderId: 'ord_1', n } }), { destination: topic, routingKey: 'ord_1' });
      await pool.query('INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope) VALUES ($1, $2, $3, $4, $5, $6)', [e.id, e.kind, e.destination, e.routingKey, e.messageType, e.envelope]);
    }
    const c = toOutboxMessage(createCommand({ id: randomUUID(), type: 'ReserveInventory', sentAt: new Date().toISOString(), correlationId: 'c', payload: { orderId: 'ord_1', lines: [] } }), { destination: 'shopflow.commands', routingKey: 'inventory.reserve' });
    await pool.query('INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope) VALUES ($1, $2, $3, $4, $5, $6)', [c.id, c.kind, c.destination, c.routingKey, c.messageType, c.envelope]);

    const p = publisher(createBrokerTransports({ rabbitPublisher, kafkaProducer: producer }));
    await p.start();
    await waitFor(async () => (await pending()) === 0, 20_000).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(p.stats)}`); });

    expect((await ch.checkQueue(QUEUES.inventoryReserve.name)).messageCount).toBe(1);
    const seen = [];
    const consumer = createEventConsumer({ kafka, groupId: `outbox-test-${Date.now()}`, topics: [topic], logger: quiet, handle: async (env) => { seen.push(env.payload.n); } });
    await consumer.start();
    await waitFor(() => seen.length === 5, 30_000).catch((e) => { throw new Error(`${e.message}: seen ${JSON.stringify(seen)} stats ${JSON.stringify(p.stats)}`); });
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    await consumer.stop();
    await p.stop();
    running.length = 0;
    await producer.stop();
    await kafkaAdmin.deleteTopics({ topics: [topic] }).catch(() => {});
    await kafkaAdmin.disconnect();
    await rabbit.stop();
  });
});
