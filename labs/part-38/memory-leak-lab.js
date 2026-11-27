#!/usr/bin/env node
/**
 * Part 38.11 lab — a memory leak in a consumer, found the way production finds it: heap after GC keeps growing,
 * then two heap snapshots are DIFFED by constructor to see what accumulates and who holds it.
 *
 * The bug is a common shape in event-driven code: per-message bookkeeping (here "attempts per messageId", kept to
 * log how often a message failed) that is deleted on the SUCCESS path only. Every message that ends in the DLQ
 * leaves its entry — and the envelope it references — behind, forever. Nothing fails; memory climbs until the
 * container's limit and the kernel's OOM killer restarts the pod (exit 137), which "fixes" it for a while.
 *
 *   node --expose-gc labs/part-38/memory-leak-lab.js [--fixed] [--json out.json]
 */
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { writeHeapSnapshot } from 'node:v8';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';

const { values: opts } = parseArgs({ options: { fixed: { type: 'boolean', default: false }, json: { type: 'string' } } });
if (typeof global.gc !== 'function') { console.error('run with node --expose-gc'); process.exit(1); }

class MessageAttempts { constructor(envelope) { this.envelope = envelope; this.attempts = 0; this.firstSeenAt = Date.now(); } }
const attempts = new Map();                                 // messageId → MessageAttempts

async function handle(envelope) {
  const a = attempts.get(envelope.messageId) ?? new MessageAttempts(envelope);
  attempts.set(envelope.messageId, a);
  a.attempts += 1;
  try {
    if (envelope.payload.poison) throw new Error('invalid ProcessPayment: currency');
    attempts.delete(envelope.messageId);                    // success path: cleaned up
  } catch (err) {
    if (opts.fixed) attempts.delete(envelope.messageId);    // the fix: clean up on EVERY exit (finally) — the DLQ has the message
    throw err;
  }
}

const envelope = (i) => ({ messageId: randomUUID(), messageType: 'ProcessPayment', correlationId: randomUUID(),
  payload: { orderId: `ord_${i}`, amount: 1999, currency: 'EUR', paymentToken: 'x'.repeat(1_500), poison: i % 5 === 0 } });

function heapAfterGc() { global.gc(); global.gc(); return process.memoryUsage().heapUsed; }

/** count objects per constructor in a heap snapshot (nodes: [type, name, id, self_size, edge_count, …]) */
function countByConstructor(file) {
  const snap = JSON.parse(readFileSync(file, 'utf8'));
  const { node_fields: fields, node_types: [types] } = snap.snapshot.meta;
  const stride = fields.length;
  const iType = fields.indexOf('type'); const iName = fields.indexOf('name'); const iSize = fields.indexOf('self_size');
  const out = new Map();
  for (let i = 0; i < snap.nodes.length; i += stride) {
    if (types[snap.nodes[i + iType]] !== 'object') continue;
    const name = snap.strings[snap.nodes[i + iName]];
    const e = out.get(name) ?? { count: 0, bytes: 0 };
    e.count += 1; e.bytes += snap.nodes[i + iSize];
    out.set(name, e);
  }
  return out;
}

const samples = [];
let n = 0;
let dlq = 0;
const batch = async (count) => { for (let k = 0; k < count; k += 1) { n += 1; await handle(envelope(n)).catch(() => { dlq += 1; }); } };
await batch(20_000);                                        // warm up
const snapA = writeHeapSnapshot(`${tmpdir()}/lab38-a.heapsnapshot`);
for (let round = 1; round <= 10; round += 1) {
  await batch(20_000);
  samples.push({ messages: n, deadLettered: dlq, heapAfterGcMiB: Number((heapAfterGc() / 2 ** 20).toFixed(1)), mapSize: attempts.size });
}
const snapB = writeHeapSnapshot(`${tmpdir()}/lab38-b.heapsnapshot`);
const a = countByConstructor(snapA);
const b = countByConstructor(snapB);
const growth = [...b.entries()].map(([name, v]) => ({ name, countDelta: v.count - (a.get(name)?.count ?? 0), bytesDelta: v.bytes - (a.get(name)?.bytes ?? 0) }))
  .filter((g) => g.countDelta > 1_000).sort((x, y) => y.bytesDelta - x.bytesDelta).slice(0, 5);
rmSync(snapA); rmSync(snapB);

console.log(`${opts.fixed ? 'FIXED' : 'LEAKING'} consumer — 1 in 5 messages is poison (→ DLQ)`);
for (const s of samples) console.log(`  ${String(s.messages).padStart(7)} messages  ${String(s.deadLettered).padStart(6)} dead-lettered  heap after GC ${String(s.heapAfterGcMiB).padStart(6)} MiB  attempts map ${s.mapSize}`);
const first = samples[0]; const last = samples.at(-1);
console.log(`  growth: ${(last.heapAfterGcMiB - first.heapAfterGcMiB).toFixed(1)} MiB per ${last.messages - first.messages} messages`);
console.log('  snapshot diff (objects that grew by > 1 000 between the two snapshots):');
for (const g of growth) console.log(`    ${g.name.padEnd(20)} +${g.countDelta} objects  +${(g.bytesDelta / 2 ** 20).toFixed(1)} MiB (self size)`);
if (!growth.length) console.log('    none');
if (opts.json) writeFileSync(opts.json, JSON.stringify({ fixed: opts.fixed, samples, growth }, null, 2));
