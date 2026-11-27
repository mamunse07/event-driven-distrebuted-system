// Part 37.4 lab (+ Part 38.2 `--readd`) — a Kafka broker disappears while ShopFlow's REAL producer and consumer run.
//
// A separate test cluster (ports 9192–9194, control endpoint 127.0.0.1:9199 — tools/kafka-test-cluster, CONTROL_ADDR)
// so the shared one stays untouched. Topic ordering.order-events.v1 as ensureTopics creates it (12 partitions,
// replication factor 3, min.insync.replicas 2). @shopflow/messaging's producer (idempotent, acks=all) sends 3 000
// events, one every 2 ms; its consumer group counts what arrives. During the run:
//   t ≈ 1 s  broker 1 is removed for good — an AZ lost (its listener closes; its partitions get new leaders)
//   t ≈ 3 s  a leader election for every partition on the two left (like MSK's rolling patching)
// `--readd`: t ≈ 5 s broker 1 comes BACK (same id, same port). Part 37 left this out (sends stuck in 3 of 4 runs);
// Part 38.2 found why — kfake closed the removed broker's listener but not its open connections, so the client
// kept a socket to a broker object that no longer led anything. tools/kafka-test-cluster now closes them
// (KEEP_CONNS_ON_REMOVE=true brings the old behaviour back, for the A/B).
// What it can show: how the CLIENTS ride through (errors, latency, duplicates, gaps). `--library-defaults`: the producer as before Part 37.
// What it cannot: kfake keeps one copy of each partition — replication, ISR shrink and unclean election are not
// simulated (Part 11.4 explains them; MSK does them).
//   KAFKA_CLUSTER_BIN=/path/to/kafka-test-cluster node labs/part-37/kafka-broker-loss-lab.js
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createKafka, createEventProducer, createEventConsumer, ensureTopics, createEvent } from '@shopflow/messaging';

const BIN = process.env.KAFKA_CLUSTER_BIN ?? 'kafka-test-cluster';
const CONTROL = 'http://127.0.0.1:9199';
const BROKERS = ['127.0.0.1:9192', '127.0.0.1:9193', '127.0.0.1:9194'];
const TOPIC = 'ordering.order-events.v1';
const N = 3_000;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const silent = { info() {}, warn() {}, error() {}, debug() {}, fatal() {}, child() { return silent; } };

const cluster = spawn(BIN, [], { env: { ...process.env, PORT: '9192', CONTROL_ADDR: '127.0.0.1:9199' }, stdio: 'ignore' });
await sleep(800);
const control = async (method, path) => (await fetch(`${CONTROL}${path}`, { method })).json();
const leaders = async () => Object.values(await control('GET', `/leaders?topic=${TOPIC}`)).reduce((acc, l) => ({ ...acc, [l]: (acc[l] ?? 0) + 1 }), {});

const kafka = createKafka({ brokers: BROKERS, clientId: 'broker-loss-lab', logger: silent });
const admin = kafka.admin();
await admin.connect();
await ensureTopics(admin, { names: [TOPIC] });
const timeline = [];
const mark = (what) => timeline.push({ t: performance.now() - t0, what });
console.log(`partitions per leader before: ${JSON.stringify(await leaders())}`);

const received = new Map();
const consumer = createEventConsumer({
  kafka, groupId: `broker-loss-${randomUUID()}`, topics: [TOPIC], logger: silent, fromBeginning: true,
  handle: async (env) => { received.set(env.payload.n, (received.get(env.payload.n) ?? 0) + 1); },
});
await consumer.start();
// --library-defaults: the producer as it was before Part 37 (message.timeout.ms 300 s)
const producer = createEventProducer({ kafka, logger: silent, deliveryTimeoutMs: process.argv.includes('--library-defaults') ? null : 30_000 });
await producer.start();
await sleep(1_500);                                     // the group is assigned

const t0 = performance.now();
const sends = [];
let errors = 0;
const latencies = [];
const drills = (async () => {
  await sleep(1_000); mark(`broker 1 lost for good ${JSON.stringify(await control('POST', '/brokers/1/remove'))}`); mark(`leaders now ${JSON.stringify(await leaders())}`);
  await sleep(2_000); await control('POST', '/leaders/shuffle'); mark(`leader election on the two left ${JSON.stringify(await leaders())}`);
  if (process.argv.includes('--readd')) {
    await sleep(2_000); mark(`broker 1 back ${JSON.stringify(await control('POST', '/brokers/1/add'))}`); mark(`leaders now ${JSON.stringify(await leaders())}`);
  }
})();
for (let n = 0; n < N; n += 1) {
  const started = performance.now();
  const envelope = createEvent({ id: randomUUID(), type: 'OrderCreated', occurredAt: new Date().toISOString(), producer: 'lab', aggregateType: 'Order', aggregateId: `ord_${n}`, correlationId: randomUUID(), payload: { n } });
  // like the outbox publisher: a failed send is sent again (the same envelope, the same eventId) until it is acknowledged
  const attempt = () => producer.send([{ topic: TOPIC, key: `ord_${n % 97}`, envelope }])
    .then(() => latencies.push(performance.now() - started), async () => { errors += 1; await sleep(500); return attempt(); });
  sends.push(attempt());
  await sleep(2);
}
// a cap, so a stuck run reports instead of hanging (the outbox would keep trying; the lab stops looking)
const capMs = Number(process.env.LAB_CAP_MS ?? 120_000);
const finished = await Promise.race([Promise.all(sends).then(() => true), sleep(capMs).then(() => false)]);
await drills;
const producedMs = performance.now() - t0;
if (!finished) mark(`cap reached: ${N - latencies.length} sends still unacknowledged`);
for (let i = 0; i < 60 && received.size < N; i += 1) await sleep(500);
await sleep(1_000);

latencies.sort((a, b) => a - b);
const q = (p) => Math.round(latencies[Math.floor(p * (latencies.length - 1))] ?? 0);
const dupes = [...received.values()].filter((c) => c > 1).length;
for (const e of timeline) console.log(`  t=${(e.t / 1000).toFixed(1)} s  ${e.what}`);
console.log(`\nproducer: ${process.argv.includes('--library-defaults') ? 'library defaults (message.timeout.ms 300 s)' : 'ShopFlow (delivery timeout 30 s)'}`);
console.log(`${latencies.length} of ${N} events acknowledged after ${(producedMs / 1000).toFixed(1)} s; ${errors} failed attempts were sent again`);
console.log(`time to acknowledgement p50 ${q(0.5)} ms · p99 ${q(0.99)} ms · max ${q(1)} ms`);
console.log(`consumed: ${received.size} distinct of ${N}, ${N - received.size} missing, ${dupes} delivered more than once (consumers deduplicate by eventId)`);

if (process.argv.includes('--json')) {
  writeFileSync(process.argv[process.argv.indexOf('--json') + 1], JSON.stringify({
    events: N, readd: process.argv.includes('--readd'), keepConns: process.env.KEEP_CONNS_ON_REMOVE === 'true', acknowledged: latencies.length, failedAttempts: errors, p99AckMs: q(0.99), maxAckMs: q(1),
    consumed: received.size, missing: N - received.size, duplicates: dupes, timeline,
  }, null, 2));
}
cluster.kill('SIGTERM');
if (!finished) process.exit(2);
await producer.stop();
await consumer.stop();
await admin.disconnect();
