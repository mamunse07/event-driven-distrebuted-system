// The whole Part 10.7 path through a broker: ProcessPayment → PSP charges → response lost →
// delayed retry via <queue>.retry.1 → same idempotency key → one charge. Emulator + real PostgreSQL.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as fake from '@onify/fake-amqplib';
import { createRabbitConnection, createPublisher, createCommand, createRetryPolicy } from '@shopflow/messaging';
import { loadConfig } from '../../src/config.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/adapters/persistence/migrate.js';
import { createFakePayFast } from '../../src/adapters/psp/fake-payfast.js';
import { createPaymentCommandConsumers, pauseWhileCircuitOpen } from '../../src/adapters/messaging/command-consumers.js';
import { PspUnavailableError } from '../../src/adapters/psp/errors.js';

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
const DB_NAME = `payment_amqp_test_${process.pid}`;
const DATABASE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, child() { return silent; } };
const URL_ = 'amqp://localhost/shopflow';

let admin; let c; let psp; let rabbit; let consumers; let publisher; let inspect;

async function waitFor(predicate, timeoutMs = 4_000) {
  const start = Date.now();
  for (;;) {
    for (let n = 1; n <= 2; n += 1) await inspect.checkQueue(`payment-service.process.retry.${n}`).catch(() => {}); // lazy expiry poke
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await migrate(DATABASE_URL, silent);
  psp = createFakePayFast();
  c = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL }), { logger: silent, psp });
  fake.resetMock();
  rabbit = createRabbitConnection({ url: URL_, connect: fake.connect, name: 'payment-test', logger: silent });
  consumers = createPaymentCommandConsumers({
    rabbit, processPayment: c.processPayment, logger: silent, retry: createRetryPolicy({ delaysMs: [20, 20] }),
  });
  publisher = createPublisher({ rabbit, logger: silent });
  await rabbit.start();
  inspect = await (await fake.connect(URL_)).createChannel();
});
afterAll(async () => {
  for (const x of consumers) await x.stop();
  await rabbit.stop();
  await c.pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.end();
});

describe('ProcessPayment over RabbitMQ', () => {
  it('charged-but-response-lost is retried after a delay and charges exactly once', async () => {
    psp.failNext({ afterCharge: true });
    await publisher.publish({
      exchange: 'shopflow.commands', routingKey: 'payment.process',
      envelope: createCommand({
        id: randomUUID(), type: 'ProcessPayment', sentAt: new Date().toISOString(), sender: 'order-service',
        correlationId: 'corr-ord_42', payload: { orderId: 'ord_42', amount: 150000, currency: 'EUR', paymentToken: 'tok_ok' },
      }),
    });
    await waitFor(async () => (await c.payments.findByOrderId(c.pool, 'ord_42'))?.status === 'SUCCEEDED');
    expect(psp.chargedCount('ord_42')).toBe(1);
    expect((await inspect.checkQueue('payment-service.process.dlq')).messageCount).toBe(0);
  });
});

describe('Part 26.6 — consumers follow the PayFast circuit', () => {
  it('open → paused: payments WAIT in the queue (no PSP calls, no DLQ, however long); half-open → one trial; closed → all paid', async () => {
    const real = createFakePayFast();
    let down = true;
    let calls = 0;
    const flaky = { ...real, charge: (r) => { calls += 1; if (down) throw new PspUnavailableError('PayFast down'); return real.charge(r); } };
    const cc = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL }), { logger: silent, psp: flaky, pspCircuit: { volumeThreshold: 3, resetTimeout: 300 } });
    for (const x of consumers) await x.stop();                      // replace the suite's consumers
    // retry delays of 20 ms: WITHOUT the pause, all 10 exhausted both retries and sat in the DLQ within ~0.4 s (control run)
    consumers = createPaymentCommandConsumers({ rabbit, processPayment: cc.processPayment, logger: silent, prefetch: 1, retry: createRetryPolicy({ delaysMs: [20, 20] }) });
    pauseWhileCircuitOpen({ circuit: cc.pspCircuit, consumers, prefetch: 1 });
    const pay = (orderId) => publisher.publish({
      exchange: 'shopflow.commands', routingKey: 'payment.process',
      envelope: createCommand({ id: randomUUID(), type: 'ProcessPayment', sentAt: new Date().toISOString(), sender: 'order-service',
        correlationId: `corr-${orderId}`, payload: { orderId, amount: 1000, currency: 'EUR', paymentToken: 'tok_ok' } }),
    });
    for (let i = 0; i < 10; i += 1) await pay(`ord_cb_${i}`);
    await waitFor(() => consumers[0].paused);
    await sleep(250);                                               // < resetTimeout: still open, still paused
    expect(calls).toBe(3);                                          // three failures opened the circuit; then nothing
    expect((await inspect.checkQueue('payment-service.process.dlq')).messageCount).toBe(0);
    expect((await inspect.checkQueue('payment-service.process')).messageCount).toBe(10);   // all waiting (3 back from their 20 ms retry)

    down = false;                                                   // PayFast recovers
    await waitFor(async () => (await cc.pool.query("SELECT count(*)::int AS n FROM payments WHERE order_id LIKE 'ord_cb_%' AND status = 'SUCCEEDED'")).rows[0].n === 10, 5_000);
    expect(cc.pspCircuit.state).toBe('closed');
    expect(consumers[0].paused).toBe(false);
    expect((await inspect.checkQueue('payment-service.process.dlq')).messageCount).toBe(0);
    cc.pspCircuit.shutdown();
    await cc.pool.end();
  });
});
