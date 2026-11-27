#!/usr/bin/env node
/**
 * Part 8 lab — delivery semantics, measured.
 *
 * A broker delivers 10 000 "charge this order" messages to a consumer that crashes
 * at random points. We count customers charged 0 times (lost) and >1 times (duplicate).
 *
 *   node labs/part-08/delivery-semantics-lab.js
 */
const MESSAGES = 10_000;
const CRASH_PROBABILITY = 0.02;   // per crash point, per delivery

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Crash extends Error {}

/**
 * ack:   'before-processing' → at-most-once   (message removed on delivery)
 *        'after-processing'  → at-least-once  (unacked message is redelivered after a crash)
 * inbox: 'none'     → no deduplication
 *        'separate' → "processed?" record written in a SEPARATE step after the side effect
 *        'atomic'   → record + side effect in ONE transaction (inbox pattern)
 */
function run({ name, ack, inbox }) {
  const random = mulberry32(2026);
  const crashHere = () => random() < CRASH_PROBABILITY;

  const queue = Array.from({ length: MESSAGES }, (_, i) => ({ messageId: `msg-${i}`, orderId: `ord-${i}` }));
  const db = { charges: new Map(), processed: new Set() };
  let deliveries = 0;
  let crashes = 0;

  const charge = (orderId) => db.charges.set(orderId, (db.charges.get(orderId) ?? 0) + 1);

  while (queue.length > 0) {
    const message = queue.shift();       // delivered (and, for at-most-once, already acked)
    deliveries += 1;
    try {
      if (crashHere()) throw new Crash('before side effect');

      if (inbox === 'atomic') {
        // BEGIN; INSERT processed ON CONFLICT DO NOTHING; if new → charge; COMMIT — all or nothing
        if (!db.processed.has(message.messageId)) {
          charge(message.orderId);
          db.processed.add(message.messageId);
        }
      } else if (inbox === 'separate') {
        if (!db.processed.has(message.messageId)) {
          charge(message.orderId);
          if (crashHere()) throw new Crash('between side effect and inbox record');
          db.processed.add(message.messageId);
        }
      } else {
        charge(message.orderId);
      }

      if (crashHere()) throw new Crash('after side effect, before ack');
      // ack → message is gone for good
    } catch (err) {
      if (!(err instanceof Crash)) throw err;
      crashes += 1;
      if (ack === 'after-processing') queue.push(message);   // broker redelivers the unacked message
    }
  }

  const counts = [...Array(MESSAGES).keys()].map((i) => db.charges.get(`ord-${i}`) ?? 0);
  return {
    scenario: name,
    deliveries,
    crashes,
    'lost (charged 0×)': counts.filter((c) => c === 0).length,
    'duplicate (charged >1×)': counts.filter((c) => c > 1).length,
    'correct (charged 1×)': counts.filter((c) => c === 1).length,
  };
}

console.table([
  run({ name: '1 at-most-once', ack: 'before-processing', inbox: 'none' }),
  run({ name: '2 at-least-once', ack: 'after-processing', inbox: 'none' }),
  run({ name: '3 at-least-once + inbox (separate step)', ack: 'after-processing', inbox: 'separate' }),
  run({ name: '4 at-least-once + inbox (same transaction)', ack: 'after-processing', inbox: 'atomic' }),
]);
