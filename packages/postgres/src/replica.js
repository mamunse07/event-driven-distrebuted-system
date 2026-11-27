/**
 * Read replicas without stale reads where it matters (Part 27.3).
 *
 * A streaming replica applies the primary's WAL a little later (lag: ms when quiet, seconds under load).
 * A read right after a write may not see it. Instead of sending every "read after my write" to the
 * primary, carry the WRITE's position in the WAL (its LSN) and let the replica answer only once it has
 * replayed that far:
 *
 *   const lsn = await currentLsn(tx);                       // inside or right after the writing transaction
 *   … return lsn to the client (header / cookie) …
 *   await reader.query(sql, values, { minLsn: lsn });       // replica if caught up within maxWaitMs, else primary
 *
 * Reads without minLsn go to the replica as they are (eventual: search-like pages, reports).
 */
export async function currentLsn(db) {
  const { rows: [r] } = await db.query('SELECT pg_current_wal_insert_lsn()::text AS lsn');
  return r.lsn;
}

export function createCausalReader({ primary, replica, maxWaitMs = 50, pollMs = 5 }) {
  const stats = { replica: 0, waited: 0, primaryFallback: 0, eventual: 0 };
  const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

  async function caughtUp(minLsn) {
    const { rows: [r] } = await replica.query('SELECT pg_last_wal_replay_lsn() >= $1::pg_lsn AS ok', [minLsn]);
    return r.ok;
  }

  return {
    stats,
    async query(text, values, { minLsn } = {}) {
      if (!minLsn) { stats.eventual += 1; return replica.query(text, values); }
      const until = Date.now() + maxWaitMs;
      let waited = false;
      for (;;) {
        try {
          if (await caughtUp(minLsn)) {
            stats.replica += 1;
            if (waited) stats.waited += 1;
            return await replica.query(text, values);
          }
        } catch { break; }                                     // replica unreachable: the primary answers
        if (Date.now() + pollMs > until) break;
        waited = true;
        await sleep(pollMs);
      }
      stats.primaryFallback += 1;
      return primary.query(text, values);
    },
  };
}
