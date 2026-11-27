#!/usr/bin/env node
/**
 * Part 38.18 lab — a producer publishes a broken OrderConfirmed. What does reporting-service's REAL projection do
 * with it, without and with the consumer-side contract guard (withContractValidation)?
 *
 * The projection runs against a recording fake pool (the SQL it would send, no database). Each case says how the
 * consumer would classify the failure: TRANSIENT (any error that is not PoisonMessageError → retried in place,
 * then retry topics 1 s / 10 s / 60 s, then the DLT as "retries-exhausted"; on a BLOCKING consumer like the saga:
 * redelivered forever) or POISON (DLT at once, with the reason; blocking consumer: partition stops, the
 * MessagesPoisoned alert fires) — or WRITTEN (it went into order_facts).
 *
 *   node labs/part-38/schema-break-lab.js [--json out.json]
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { PoisonMessageError, createEvent } from '@shopflow/messaging';
import { withContractValidation } from '@shopflow/contracts';
import { makeOrderFactsProjection } from '../../services/reporting-service/src/application/order-facts-projection.js';

const { values: opts } = parseArgs({ options: { json: { type: 'string' } } });
const writes = [];
const pool = { query: async (sql, params) => { writes.push(params); return { rowCount: 1 }; } };
const projection = makeOrderFactsProjection({ pool });
const guarded = withContractValidation(projection, { poison: (m) => new PoisonMessageError(m) });

const confirmed = (payload, version = 2) => ({
  ...createEvent({ id: randomUUID(), type: 'OrderConfirmed', occurredAt: new Date().toISOString(), producer: 'order-service',
    correlationId: 'c', aggregateType: 'Order', aggregateId: 'ord_1', payload }), eventVersion: version,
});
const good = { orderId: 'ord_1', customerId: 'usr_1', paymentId: 'pay_1', total: { amountMinor: 1999, currency: 'EUR' } };
const CASES = [
  ['valid v2', confirmed(good)],
  ['new optional field (additive)', confirmed({ ...good, loyaltyPoints: 20 })],
  ['field removed: total', confirmed((({ total, ...rest }) => rest)(good))],
  ['field renamed: total → amount', confirmed({ ...(({ total, ...rest }) => rest)(good), amount: good.total })],
  ['type changed: amountMinor "1999" (string)', confirmed({ ...good, total: { amountMinor: '1999', currency: 'EUR' } })],
  ['v1 shape sent as v2', confirmed({ orderId: 'ord_1', customerId: 'usr_1', paymentId: 'pay_1', totalAmount: 1999, currency: 'EUR' })],
  ['unit changed: euros, not cents (19)', confirmed({ ...good, total: { amountMinor: 19, currency: 'EUR' } })],
  ['currency lower-case "eur"', confirmed({ ...good, total: { amountMinor: 1999, currency: 'eur' } })],
];

async function classify(handler, envelope) {
  const before = writes.length;
  try {
    await handler(envelope, { partition: 0, offset: '1' });
    return { outcome: writes.length > before ? 'WRITTEN' : 'ignored', wrote: writes.at(-1)?.slice(0, 5) };
  } catch (err) {
    return { outcome: err instanceof PoisonMessageError ? 'POISON' : 'TRANSIENT', error: err.message.slice(0, 140) };
  }
}

const rows = [];
for (const [name, envelope] of CASES) rows.push({ name, unguarded: await classify(projection, envelope), guarded: await classify(guarded, envelope) });
console.log('case                                       without guard           with guard');
for (const r of rows) {
  const fmt = (x) => (x.outcome === 'WRITTEN' ? `WRITTEN ${JSON.stringify(x.wrote?.slice(2, 4))}` : x.outcome);
  console.log(`${r.name.padEnd(43)}${fmt(r.unguarded).padEnd(24)}${fmt(r.guarded)}`);
}
console.log('\nerrors:');
for (const r of rows) for (const k of ['unguarded', 'guarded']) if (r[k].error) console.log(`  ${r.name} / ${k}: ${r[k].error}`);
if (opts.json) writeFileSync(opts.json, JSON.stringify(rows, null, 2));
