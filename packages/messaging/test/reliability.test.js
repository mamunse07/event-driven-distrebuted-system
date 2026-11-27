// Part 10 — delayed retry, reasoned dead-lettering, DLQ replay, channel recovery.
// Broker: @onify/fake-amqplib. It honours per-message `expiration` + DLX, but expires LAZILY —
// only when somebody touches the wait queue (real RabbitMQ expires at the queue head on its own).
// So waitFor() pokes the wait queues each tick. These tests check WHERE messages go, not timing.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as fake from '@onify/fake-amqplib';
import {
  QUEUES, assertWorkQueue, assertRetryQueues, createRabbitConnection, createConsumer,
  createRetryPolicy, PoisonMessageError, HEADERS, peekDeadLetters, replayDeadLetters, createCommand,
} from '../src/index.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const AMQP_URL = 'amqp://localhost/shopflow';
const Q = QUEUES.inventoryRelease;

let admin;
const touchWaitQueues = async () => {
  for (let n = 1; n <= 3; n += 1) await admin.checkQueue(`${Q.name}.retry.${n}`).catch(() => {});
};
async function waitFor(predicate, timeoutMs = 4_000) {
  const start = Date.now();
  while ((await touchWaitQueues(), !(await predicate()))) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

let rabbit;
const depth = async (q) => (await admin.checkQueue(q)).messageCount;
const send = (payload = { orderId: 'ord_1', skus: ['A'] }) => admin.publish('shopflow.commands', 'inventory.release',
  Buffer.from(JSON.stringify(createCommand({ id: randomUUID(), sentAt: new Date().toISOString(), type: 'ReleaseInventory', correlationId: 'c', payload }))),
  { persistent: true, messageId: 'm-test', type: 'ReleaseInventory' });

const policy = createRetryPolicy({ delaysMs: [20, 40, 60], jitter: 0.2 });

function start(handle, opts = {}) {
  const consumer = createConsumer({
    rabbit, queue: Q.name, logger: silent, handle, retry: policy, reopenDelayMs: 20,
    setup: async (ch) => { await assertWorkQueue(ch, Q); await assertRetryQueues(ch, Q, policy); },
    ...opts,
  });
  return consumer;
}

beforeEach(async () => {
  fake.resetMock();
  rabbit = createRabbitConnection({ url: AMQP_URL, connect: fake.connect, name: 'rel-test', logger: silent, baseDelayMs: 5 });
  admin = await (await fake.connect(AMQP_URL)).createChannel();
});
afterEach(async () => { await rabbit.stop(); });

describe('retry policy', () => {
  it('jitter stays inside [base × (1 − jitter), base]; budget is the sum', () => {
    const low = createRetryPolicy({ delaysMs: [1000, 5000], jitter: 0.2, random: () => 1 });
    const high = createRetryPolicy({ delaysMs: [1000, 5000], jitter: 0.2, random: () => 0 });
    expect([low.delayFor(1), high.delayFor(1)]).toEqual([800, 1000]);
    expect([low.delayFor(2), high.delayFor(2)]).toEqual([4000, 5000]);
    expect(low.budgetMs).toBe(6000);
    expect(low.maxRetries).toBe(2);
    expect(() => createRetryPolicy({ delaysMs: [] })).toThrow();
  });
});

describe('delayed retry', () => {
  it('a transient failure waits in <queue>.retry.1 and then succeeds, with the retry count visible', async () => {
    const calls = [];
    const consumer = start(async (_env, meta) => {
      calls.push(meta.retries);
      if (calls.length === 1) throw new Error('could not serialize access');
    });
    await rabbit.start();
    send();
    await waitFor(() => calls.length === 2 && consumer.inFlight === 0);
    expect(calls).toEqual([0, 1]);
    expect(await depth(Q.name)).toBe(0);
    expect(await depth(`${Q.name}.dlq`)).toBe(0);
  });

  it('after maxRetries the message is dead-lettered with reason retries-exhausted', async () => {
    const calls = [];
    start(async (_env, meta) => { calls.push(meta.retries); throw new Error('postgres down'); });
    await rabbit.start();
    send();
    await waitFor(async () => (await depth(`${Q.name}.dlq`)) === 1);
    expect(calls).toEqual([0, 1, 2, 3]); // original + 3 retries
    const dead = await admin.get(`${Q.name}.dlq`, { noAck: true });
    expect(dead.properties.headers).toMatchObject({
      [HEADERS.deadReason]: 'retries-exhausted', [HEADERS.error]: 'postgres down', [HEADERS.retryCount]: 3, [HEADERS.queue]: Q.name,
    });
    expect(dead.properties.messageId).toBe('m-test'); // identity survives every hop
  });

  it('poison skips retries and carries the reason', async () => {
    let calls = 0;
    start(async () => { calls += 1; throw new PoisonMessageError('RESERVATION_NOT_FOUND: ord_1'); });
    await rabbit.start();
    send();
    await waitFor(async () => (await depth(`${Q.name}.dlq`)) === 1);
    expect(calls).toBe(1);
    const dead = await admin.get(`${Q.name}.dlq`, { noAck: true });
    expect(dead.properties.headers[HEADERS.deadReason]).toBe('poison');
    expect(dead.properties.headers[HEADERS.error]).toMatch(/RESERVATION_NOT_FOUND/);
  });
});

describe('DLQ tools', () => {
  it('peek leaves messages in place; replay moves them back with a fresh retry budget', async () => {
    let broken = true;
    const seen = [];
    start(async (_env, meta) => {
      seen.push(meta.headers[HEADERS.replayCount] ?? 0);
      if (broken) throw new PoisonMessageError('unknown template');
    });
    await rabbit.start();
    send(); send();
    await waitFor(async () => (await depth(`${Q.name}.dlq`)) === 2);

    const peeked = await peekDeadLetters(admin, Q.name);
    expect(peeked).toHaveLength(2);
    expect(peeked[0]).toMatchObject({ reason: 'poison', error: 'unknown template', type: 'ReleaseInventory' });
    await waitFor(async () => (await depth(`${Q.name}.dlq`)) === 2); // still there

    broken = false; // "the fix is deployed"
    const confirmCh = await (await fake.connect(AMQP_URL)).createConfirmChannel();
    const result = await replayDeadLetters(confirmCh, Q.name, { limit: 1, ratePerSec: 0 });
    expect(result.replayed).toHaveLength(1);
    await waitFor(() => seen.length === 3);
    expect(seen[2]).toBe(1);                         // replay count travels with the message
    expect(await depth(`${Q.name}.dlq`)).toBe(1);   // limit respected
  });

  it('replay filter skips non-matching messages without reordering them away', async () => {
    start(async () => { throw new PoisonMessageError('bad'); });
    await rabbit.start();
    send(); send(); send();
    await waitFor(async () => (await depth(`${Q.name}.dlq`)) === 3);
    const confirmCh = await (await fake.connect(AMQP_URL)).createConfirmChannel();
    const result = await replayDeadLetters(confirmCh, Q.name, { ratePerSec: 0, filter: (s) => s.error === 'no-match' });
    expect(result).toEqual({ replayed: [], skipped: 3 });
    await waitFor(async () => (await depth(`${Q.name}.dlq`)) === 3);
  });
});

describe('channel-level recovery', () => {
  it('a closed channel is reopened while the connection lives', async () => {
    const seen = [];
    const consumer = start(async (env) => { seen.push(env.payload.orderId); });
    await rabbit.start();
    send({ orderId: 'before', skus: ['A'] });
    await waitFor(() => seen.length === 1);

    const old = consumer.channelForTesting;
    await old.close();                             // e.g. a 406 after a double ack
    await waitFor(() => consumer.channelForTesting && consumer.channelForTesting !== old);

    send({ orderId: 'after', skus: ['A'] });
    await waitFor(() => seen.length === 2);
    expect(seen).toEqual(['before', 'after']);
  });

  it('stop() does not trigger a reopen', async () => {
    const consumer = start(async () => {});
    await rabbit.start();
    await consumer.stop();
    await sleep(60);
    expect(consumer.channelForTesting).toBeNull();
  });
});
