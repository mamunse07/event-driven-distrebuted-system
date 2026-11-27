#!/usr/bin/env node
/**
 * Part 10 lab — "payment succeeded, consumer crashed before ACK", measured.
 *
 * 10 000 ProcessPayment commands. The consumer can crash at three points:
 *   C1 before calling the PSP
 *   C2 after the PSP charged, before we hear the answer (timeout / response lost / process died)
 *   C3 after our DB commit, before the broker gets the ACK
 * Every crash means the broker redelivers the SAME message. We count customers charged twice.
 *
 *   node labs/part-10/double-charge-lab.js
 */
const COMMANDS = 10_000;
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

/** A PSP. `idempotent`: same key → stored result. `queryable`: lookup by merchant reference. */
function createPsp({ idempotent, queryable }) {
  const byKey = new Map();
  const byReference = new Map();
  const charges = new Map();      // orderId → times money actually moved
  return {
    charge({ key, orderId }) {
      if (idempotent && byKey.has(key)) return byKey.get(key);
      charges.set(orderId, (charges.get(orderId) ?? 0) + 1);
      const result = { ok: true, ref: `pf_${orderId}_${charges.get(orderId)}` };
      byKey.set(key, result);
      byReference.set(orderId, result);
      return result;
    },
    findByReference(orderId) {
      if (!queryable) throw new Error('this PSP has no status API');
      return byReference.get(orderId) ?? null;
    },
    charges,
  };
}

/**
 * Strategies. `db` is our database: a Map that only changes on commit (atomic).
 *   inbox:     processed message ids, committed with the outcome
 *   payments:  orderId → status
 */
const STRATEGIES = {
  'A naive (charge, then save)': {
    psp: { idempotent: false, queryable: false },
    handle(msg, db, psp, crash) {
      crash('C1');
      psp.charge({ key: `${Math.random()}`, orderId: msg.orderId });
      crash('C2');
      db.payments.set(msg.orderId, 'SUCCEEDED');
      crash('C3');
    },
  },
  'B inbox only': {
    psp: { idempotent: false, queryable: false },
    handle(msg, db, psp, crash) {
      if (db.inbox.has(msg.messageId)) return;            // exact redelivery → skip
      crash('C1');
      psp.charge({ key: `${Math.random()}`, orderId: msg.orderId });
      crash('C2');
      db.inbox.add(msg.messageId); db.payments.set(msg.orderId, 'SUCCEEDED'); // one commit
      crash('C3');
    },
  },
  'C inbox + PSP idempotency key = orderId': {
    psp: { idempotent: true, queryable: false },
    handle(msg, db, psp, crash) {
      if (db.inbox.has(msg.messageId)) return;
      crash('C1');
      psp.charge({ key: msg.orderId, orderId: msg.orderId });
      crash('C2');
      db.inbox.add(msg.messageId); db.payments.set(msg.orderId, 'SUCCEEDED');
      crash('C3');
    },
  },
  'D no PSP keys: INITIATED marker + status query': {
    psp: { idempotent: false, queryable: true },
    handle(msg, db, psp, crash) {
      if (db.inbox.has(msg.messageId)) return;
      if (db.payments.get(msg.orderId) === 'INITIATED') {
        // We may have charged before crashing — ask before charging again.
        const found = psp.findByReference(msg.orderId);
        if (found) { db.inbox.add(msg.messageId); db.payments.set(msg.orderId, 'SUCCEEDED'); return; }
      } else {
        db.payments.set(msg.orderId, 'INITIATED');      // committed BEFORE the PSP call
      }
      crash('C1');
      psp.charge({ key: `${Math.random()}`, orderId: msg.orderId });
      crash('C2');
      db.inbox.add(msg.messageId); db.payments.set(msg.orderId, 'SUCCEEDED');
      crash('C3');
    },
  },
};

function run(name, strategy) {
  const random = mulberry32(42);
  const psp = createPsp(strategy.psp);
  const db = { inbox: new Set(), payments: new Map() };
  const crash = () => { if (random() < CRASH_PROBABILITY) throw new Crash(); };
  let deliveries = 0;

  for (let i = 0; i < COMMANDS; i += 1) {
    const msg = { messageId: `m_${i}`, orderId: `ord_${i}` };
    for (;;) {                          // at-least-once: redeliver until acked
      deliveries += 1;
      try { strategy.handle(msg, db, psp, crash); break; } catch (err) { if (!(err instanceof Crash)) throw err; }
    }
  }
  const counts = [...Array(COMMANDS).keys()].map((i) => psp.charges.get(`ord_${i}`) ?? 0);
  return {
    strategy: name,
    deliveries,
    'charged 0×': counts.filter((n) => n === 0).length,
    'charged 1×': counts.filter((n) => n === 1).length,
    'charged 2×+': counts.filter((n) => n > 1).length,
  };
}

console.log(`${COMMANDS} payments, crash probability ${CRASH_PROBABILITY * 100}% at each of C1, C2, C3\n`);
console.table(Object.entries(STRATEGIES).map(([name, s]) => run(name, s)));
console.log(`
A: every crash after the charge (C2, C3) becomes a second charge.
B: the inbox fixes C3 (outcome committed), but NOT C2 — nothing was committed before the crash.
C: the PSP returns the stored result for the same key → the C2 window is closed by the provider.
D: no provider keys? Commit INITIATED first; on redelivery ASK the PSP before charging again.
   (Only safe if the status API is consistent with the charge — check your provider.)`);
