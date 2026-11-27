import { describe, it, expect } from 'vitest';
import { createCausalReader } from '../src/index.js';

// The routing decisions of the causal reader, with stand-ins for the two databases.
// The real thing (a streaming replica under load) is measured in labs/part-27/replica-lab.js.
function fakeDb(name, { replayed = '0/0', down = false } = {}) {
  const db = {
    name, calls: [], replayed, down,
    async query(text, values) {
      if (db.down) throw new Error('connection refused');
      if (text.includes('pg_last_wal_replay_lsn')) {
        const lsn = (s) => s.split('/').reduce((acc, h) => acc * 2 ** 32 + parseInt(h, 16), 0);
        return { rows: [{ ok: lsn(db.replayed) >= lsn(values[0]) }] };
      }
      db.calls.push(text);
      return { rows: [{ from: name }] };
    },
  };
  return db;
}

describe('createCausalReader (Part 27.3)', () => {
  it('no token → replica (eventual); caught-up token → replica; behind → waits, then the primary', async () => {
    const primary = fakeDb('primary');
    const replica = fakeDb('replica', { replayed: '0/1000' });
    const reader = createCausalReader({ primary, replica, maxWaitMs: 30, pollMs: 5 });

    expect((await reader.query('SELECT 1')).rows[0].from).toBe('replica');
    expect((await reader.query('SELECT 2', [], { minLsn: '0/0FFF' })).rows[0].from).toBe('replica');
    const t = Date.now();
    expect((await reader.query('SELECT 3', [], { minLsn: '0/2000' })).rows[0].from).toBe('primary');
    expect(Date.now() - t).toBeGreaterThanOrEqual(20);              // it waited before giving up
    expect(reader.stats).toEqual({ replica: 1, waited: 0, primaryFallback: 1, eventual: 1 });
  });

  it('a replica that catches up while we wait answers the read; an unreachable replica → the primary at once', async () => {
    const primary = fakeDb('primary');
    const replica = fakeDb('replica', { replayed: '0/1000' });
    const reader = createCausalReader({ primary, replica, maxWaitMs: 200, pollMs: 5 });
    setTimeout(() => { replica.replayed = '0/3000'; }, 20);
    expect((await reader.query('SELECT 1', [], { minLsn: '0/2000' })).rows[0].from).toBe('replica');
    expect(reader.stats.waited).toBe(1);

    replica.down = true;
    const t = Date.now();
    expect((await reader.query('SELECT 2', [], { minLsn: '0/2000' })).rows[0].from).toBe('primary');
    expect(Date.now() - t).toBeLessThan(50);
  });
});
