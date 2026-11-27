#!/usr/bin/env node
/**
 * Part 9 lab — exchange types, prefetch and ack/nack, observed.
 *
 *   node labs/part-09/exchange-types-lab.js                  # in-process emulator (no Docker)
 *   AMQP_URL=amqp://shopflow:rabbitmq_dev_pw@localhost:5672/shopflow \
 *     node labs/part-09/exchange-types-lab.js                # real RabbitMQ from compose.yaml
 *
 * Everything it declares is prefixed `lab.` and deleted at the end.
 */
import { setTimeout as sleep } from 'node:timers/promises';

const AMQP_URL = process.env.AMQP_URL;
const { connect } = AMQP_URL ? await import('amqplib') : await import('@onify/fake-amqplib');
const conn = await connect(AMQP_URL ?? 'amqp://localhost/lab');
const ch = await conn.createChannel();
console.log(`broker: ${AMQP_URL ? 'REAL RabbitMQ' : 'in-process emulator'}\n`);

const queues = [];
async function queue(name, exchange, keys) {
  await ch.assertQueue(name, { durable: false, autoDelete: false });
  for (const key of keys) await ch.bindQueue(name, exchange, key);
  queues.push(name);
}
async function drain(name) {
  const got = [];
  for (let m = await ch.get(name, { noAck: true }); m; m = await ch.get(name, { noAck: true })) got.push(m.fields.routingKey);
  return got;
}
const publish = (exchange, key) => ch.publish(exchange, key, Buffer.from(key));

// ---------- 1. direct: exact match on routing key ----------
await ch.assertExchange('lab.direct', 'direct', { durable: false });
await queue('lab.reserve', 'lab.direct', ['inventory.reserve']);
await queue('lab.release', 'lab.direct', ['inventory.release']);
for (const k of ['inventory.reserve', 'inventory.release', 'inventory.RESERVE']) publish('lab.direct', k);
await sleep(50);
console.log('1. DIRECT   lab.reserve ←', await drain('lab.reserve'));
console.log('            lab.release ←', await drain('lab.release'), '   (inventory.RESERVE matched nothing → dropped)');

// ---------- 2. topic: * = one word, # = zero or more ----------
await ch.assertExchange('lab.topic', 'topic', { durable: false });
await queue('lab.email', 'lab.topic', ['notification.email.*']);
await queue('lab.audit', 'lab.topic', ['notification.#']);
for (const k of ['notification.email.order-confirmed', 'notification.sms.order-confirmed', 'notification.email.order.vip']) publish('lab.topic', k);
await sleep(50);
console.log('\n2. TOPIC    lab.email (notification.email.*) ←', await drain('lab.email'));
console.log('            lab.audit (notification.#)       ←', await drain('lab.audit'));

// ---------- 3. fanout: routing key ignored, every bound queue gets a copy ----------
await ch.assertExchange('lab.fanout', 'fanout', { durable: false });
await queue('lab.cache-a', 'lab.fanout', ['']);
await queue('lab.cache-b', 'lab.fanout', ['']);
publish('lab.fanout', 'whatever');
await sleep(50);
console.log('\n3. FANOUT   cache-a ←', await drain('lab.cache-a'), ' cache-b ←', await drain('lab.cache-b'));

// ---------- 4. prefetch: a slow consumer does not hoard messages ----------
await queue('lab.work', 'lab.direct', ['work']);
for (let i = 0; i < 20; i += 1) publish('lab.direct', 'work');
const counts = { fast: 0, slow: 0 };
async function worker(name, delayMs) {
  const c = await conn.createChannel();
  await c.prefetch(1);
  await c.consume('lab.work', async (m) => { await sleep(delayMs); counts[name] += 1; c.ack(m); });
  return c;
}
const workers = [await worker('fast', 5), await worker('slow', 60)];
await sleep(400);
console.log(`\n4. PREFETCH=1  fast consumer: ${counts.fast} msgs, slow consumer: ${counts.slow} msgs`);
console.log('   (prefetch=1 → work goes to whoever is free; with a huge prefetch the slow one would hoard half)');
for (const w of workers) await w.close();

// ---------- 5. nack: requeue vs dead-letter ----------
await ch.assertExchange('lab.dlx', 'direct', { durable: false });
await queue('lab.dead', 'lab.dlx', ['lab.job']);
await ch.assertQueue('lab.job', { durable: false, deadLetterExchange: 'lab.dlx', deadLetterRoutingKey: 'lab.job' });
queues.push('lab.job');
await ch.bindQueue('lab.job', 'lab.direct', 'job');
publish('lab.direct', 'job');
const seen = [];
const jc = await conn.createChannel();
await jc.consume('lab.job', (m) => {
  seen.push(m.fields.redelivered === true ? 'redelivered' : 'first');
  if (seen.length === 1) jc.nack(m, false, true);   // transient → requeue
  else jc.nack(m, false, false);                     // poison → dead-letter
});
await sleep(100);
await jc.close();
console.log(`\n5. NACK     deliveries: ${seen.join(' → ')};  lab.dead now holds ${(await ch.checkQueue('lab.dead')).messageCount} message`);

for (const q of queues) await ch.deleteQueue(q);
for (const e of ['lab.direct', 'lab.topic', 'lab.fanout', 'lab.dlx']) await ch.deleteExchange(e);
await conn.close();
