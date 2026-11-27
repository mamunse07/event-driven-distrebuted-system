/**
 * Clock-skew guard (Part 26.5).
 *
 * Several ShopFlow jobs compare a timestamp written by one process with "now" on ANOTHER process:
 * reservation expiry (inventory), saga deadlines (order), key promotion (auth), reconciliation
 * (payment). Their safety margins assume the clocks agree to within a second or so. NTP normally
 * gives milliseconds; a broken NTP, a restored VM snapshot or a misconfigured container does not.
 *
 * The database is the one clock every replica of a service shares, so each process measures itself
 * against it — the same way NTP does, from one round trip:
 *
 *   t0 = our clock … SELECT clock_timestamp() … t1 = our clock
 *   offset = db − (t0 + t1) / 2          (positive: our clock is BEHIND the database)
 *   uncertainty = (t1 − t0) / 2          (the true offset is within offset ± uncertainty)
 *
 * A job asks guard.ok() before every run: when the skew might exceed maxSkewMs (or nothing was
 * measured recently), the job is SKIPPED and an error is logged. A skipped sweep or timeout tick is
 * late; a sweep from a clock that runs ahead releases stock that a paying customer still holds.
 */
export async function measureClockSkew(pool, { clock = { now: () => new Date() } } = {}) {
  const t0 = clock.now().getTime();
  const { rows: [r] } = await pool.query('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS db');
  const t1 = clock.now().getTime();
  return { offsetMs: Math.round(r.db - (t0 + t1) / 2), uncertaintyMs: Math.ceil((t1 - t0) / 2) };
}

export function createClockGuard({ pool, clock = { now: () => new Date() }, maxSkewMs = 1_000, intervalMs = 30_000, logger }) {
  let last = null;                                   // { offsetMs, uncertaintyMs, at }
  let timer = null;
  const stats = { measurements: 0, skipped: 0, lastOffsetMs: null };

  async function measure() {
    try {
      const m = await measureClockSkew(pool, { clock });
      last = { ...m, at: Date.now() };
      stats.measurements += 1;
      stats.lastOffsetMs = m.offsetMs;
      if (Math.abs(m.offsetMs) + m.uncertaintyMs > maxSkewMs) {
        logger?.error({ offsetMs: m.offsetMs, uncertaintyMs: m.uncertaintyMs, maxSkewMs }, 'clock skew against the database too large — time-based jobs paused');
      }
    } catch (err) {
      logger?.warn({ err: err.message }, 'clock skew measurement failed');
    }
    return last;
  }

  /** true only with a recent measurement that proves |skew| ≤ maxSkewMs */
  function ok() {
    if (!last || Date.now() - last.at > 3 * intervalMs) return false;
    return Math.abs(last.offsetMs) + last.uncertaintyMs <= maxSkewMs;
  }

  return {
    name: 'clock-guard',
    stats,
    measure,
    ok,
    /** Runs fn only if the clock is trustworthy; otherwise counts and skips. */
    async run(job, fn) {
      if (!ok()) {
        stats.skipped += 1;
        logger?.warn({ job, lastOffsetMs: last?.offsetMs ?? null }, 'job skipped: clock not verified against the database');
        return undefined;
      }
      return fn();
    },
    async start() {
      await measure();
      timer = setInterval(measure, intervalMs);
      timer.unref();
    },
    async stop() { clearInterval(timer); },
  };
}
