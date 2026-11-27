#!/usr/bin/env node
/**
 * DLQ operations CLI (Part 10.4). Works on <queue>.dlq for a ShopFlow work queue.
 *
 *   AMQP_URL=amqp://shopflow:rabbitmq_dev_pw@localhost:5672/shopflow node tools/dlq.js peek notification-service.email
 *   ... node tools/dlq.js replay notification-service.email --limit 50 --rate 10 --reason poison
 *   ... node tools/dlq.js replay inventory-service.release --type ReleaseInventory --dry-run
 *   ... node tools/dlq.js summary payment-service.process --limit 5000          (Part 38.9: groups, not rows)
 *   ... node tools/dlq.js replay payment-service.process --fingerprint '<the group's fingerprint>' --rate 5
 *
 * Replay goes through shopflow.retry (routing key = queue name), so it reaches ONLY that queue,
 * with a fresh retry budget. Run it AFTER the fix is deployed — replaying into the same bug
 * just moves the messages back here.
 */
import { parseArgs } from 'node:util';
import amqplib from 'amqplib';
import { peekDeadLetters, replayDeadLetters, summarizeDeadLetters, errorFingerprint, QUEUES } from '@shopflow/messaging';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: 'string', default: '20' },
    rate: { type: 'string', default: '10' },        // messages per second
    reason: { type: 'string' },                      // poison | retries-exhausted | delivery_limit
    type: { type: 'string' },                        // message type filter
    fingerprint: { type: 'string' },                 // Part 38.9: one group from `summary`
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});
const [command, queue] = positionals;
const known = Object.values(QUEUES).map((q) => q.name);

if (values.help || !['peek', 'replay', 'summary'].includes(command) || !queue) {
  console.log('usage: node tools/dlq.js <peek|summary|replay> <queue> [--limit N] [--rate N] [--reason R] [--type T] [--fingerprint F] [--dry-run]');
  console.log(`queues: ${known.join(', ')}`);
  process.exit(command ? 1 : 0);
}
if (!known.includes(queue)) {
  console.error(`unknown queue ${queue}`);
  process.exit(1);
}
if (!process.env.AMQP_URL) {
  console.error('AMQP_URL is required');
  process.exit(1);
}

const limit = Number(values.limit);
const filter = (s) => (!values.reason || s.reason === values.reason) && (!values.type || s.type === values.type)
  && (!values.fingerprint || errorFingerprint(s.error) === values.fingerprint);
const conn = await amqplib.connect(process.env.AMQP_URL, { clientProperties: { connection_name: 'dlq-cli' } });
try {
  if (command === 'summary') {
    // holds up to --limit messages unacked while it reads (then nacks them back): keep it in the thousands
    const channel = await conn.createChannel();
    const rows = await peekDeadLetters(channel, queue, { limit });
    const groups = summarizeDeadLetters(rows);
    console.table(groups.map((g) => ({ count: g.count, type: g.type, reason: g.reason, fingerprint: g.fingerprint, first: g.firstFailedAt, last: g.lastFailedAt, replayedBefore: g.replayed })));
    console.log(`${rows.length} dead letters read${rows.length === limit ? ` (limit ${limit} — there may be more)` : ''}, ${groups.length} groups`);
  } else if (command === 'peek' || values['dry-run']) {
    const channel = await conn.createChannel();
    const rows = (await peekDeadLetters(channel, queue, { limit })).filter(filter);
    console.table(rows);
    if (values['dry-run']) console.log(`dry run: ${rows.length} message(s) would be replayed`);
  } else {
    const channel = await conn.createConfirmChannel();
    const { replayed, skipped } = await replayDeadLetters(channel, queue, { limit, ratePerSec: Number(values.rate), filter });
    console.log(`replayed ${replayed.length}, left ${skipped} non-matching message(s) in ${queue}.dlq`);
  }
} finally {
  await conn.close();
}
