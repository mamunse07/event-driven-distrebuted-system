// Part 38.9 — dead letters grouped by fingerprint
import { describe, it, expect } from 'vitest';
import { summarizeDeadLetters, errorFingerprint } from '../src/index.js';

describe('DLQ summary (Part 38.9)', () => {
  it('fingerprints replace ids, numbers and quoted values', () => {
    expect(errorFingerprint('invalid ProcessPayment: amount 0 for ord_9f2c')).toBe('invalid ProcessPayment: amount <n> for <ord>');
    expect(errorFingerprint('row 3fa85f64-5717-4562-b3fc-2c963f66afa6 "x" missing')).toBe('row <uuid> <str> missing');
  });
  it('40 rows of three causes become three groups, largest first', () => {
    const rows = [
      ...Array.from({ length: 25 }, (_, i) => ({ messageId: `m${i}`, type: 'ProcessPayment', reason: 'poison', error: `invalid ProcessPayment: currency for ord_${i}`, failedAt: `2026-11-27T01:${String(i).padStart(2, '0')}:00Z`, replays: 0 })),
      ...Array.from({ length: 10 }, (_, i) => ({ messageId: `t${i}`, type: 'ProcessPayment', reason: 'retries-exhausted', error: `PayFast charge exceeded 10000 ms — outcome unknown`, failedAt: '2026-11-27T02:00:00Z', replays: i < 2 ? 1 : 0 })),
      ...Array.from({ length: 5 }, (_, i) => ({ messageId: `x${i}`, type: 'RefundPayment', reason: 'poison', error: `no refundable charge pay_${i}`, failedAt: '2026-11-27T02:10:00Z', replays: 0 })),
    ];
    const g = summarizeDeadLetters(rows);
    expect(g.map((x) => [x.count, x.reason])).toEqual([[25, 'poison'], [10, 'retries-exhausted'], [5, 'poison']]);
    expect(g[0].firstFailedAt).toBe('2026-11-27T01:00:00Z');
    expect(g[0].lastFailedAt).toBe('2026-11-27T01:24:00Z');
    expect(g[1].replayed).toBe(2);
    expect(g[2].samples).toHaveLength(3);
  });
});
