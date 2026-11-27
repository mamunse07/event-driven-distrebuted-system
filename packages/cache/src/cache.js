import { withTimeout } from './redis.js';

/**
 * Cache-aside with the four protections ShopFlow needs (Part 21, ADR-006):
 *
 *   1. FAIL-OPEN      Redis slow or down → the loader answers (each cache call costs ≤ timeoutMs).
 *                     The cache is an optimisation; it must never be a dependency.
 *   2. NO STAMPEDE    - in-process single-flight: one load per key per instance at a time;
 *                     - stale-while-revalidate: after the soft TTL the old value is served at once and
 *                       ONE instance (Redis NX lock) refreshes it in the background.
 *   3. NEVER BACKWARDS writes carry the source's version; a Lua compare-and-set refuses to replace
 *                     a newer version with an older one (the "stale set" race of delete-on-write).
 *   4. NEGATIVE CACHE "not found" is cached briefly, so floods of unknown ids do not reach the database.
 *
 *   5. STALE-IF-ERROR (Part 25.4, optional) the source is DOWN → an entry past its stale window is
 *                     still served, flagged through onStaleIfError, instead of an error. Entries are then
 *                     kept for staleIfErrorMs (more Redis memory: size it, Part 21).
 *
 * Entry stored under `<namespace>:<id>`: { v: value | null, ver: number | null, fresh: epochMs }.
 * Redis TTL = soft TTL (with ±jitter) + max(staleMs, staleIfErrorMs); after that the key is gone.
 */
const CAS_SET = `
local cur = redis.call('GET', KEYS[1])
if cur and ARGV[2] ~= '' then
  local ok, d = pcall(cjson.decode, cur)
  if ok and type(d) == 'table' and type(d.ver) == 'number' and d.ver > tonumber(ARGV[2]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
return 1`;

export function createCache({
  redis, namespace, logger,
  ttlMs = 5 * 60_000, staleMs = 60_000, staleIfErrorMs = 0, jitter = 0.1, negativeTtlMs = 30_000, timeoutMs = 50, lockMs = 5_000,
  now = () => Date.now(),
}) {
  const client = redis.client;
  const inflight = new Map();                                     // id → Promise (single-flight)
  const stats = { hits: 0, staleHits: 0, misses: 0, loads: 0, errors: 0, casRejected: 0, staleIfError: 0 };
  const keyOf = (id) => `${namespace}:${id}`;
  const softTtl = (isNull) => {
    const base = isNull ? negativeTtlMs : ttlMs;
    return Math.round(base * (1 + (Math.random() * 2 - 1) * jitter));   // ±jitter: keys loaded together do not expire together
  };
  const call = (p) => withTimeout(p, timeoutMs);

  async function write(id, value, version) {
    const ttl = softTtl(value === null);
    const entry = JSON.stringify({ v: value, ver: version ?? null, fresh: now() + ttl });
    try {
      const ok = await call(client.eval(CAS_SET, {
        keys: [keyOf(id)], arguments: [entry, version == null ? '' : String(version), String(ttl + Math.max(staleMs, staleIfErrorMs))],
      }));
      if (ok === 0) stats.casRejected += 1;
    } catch (err) {
      stats.errors += 1;
      logger?.debug?.({ err: err.message, id }, 'cache write skipped');
    }
  }

  function loadOnce(id, loader, versionOf) {
    if (inflight.has(id)) return inflight.get(id);
    const p = (async () => {
      stats.loads += 1;
      const value = await loader();
      await write(id, value ?? null, value == null ? null : versionOf?.(value));
      return value ?? null;
    })().finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  }

  async function refreshInBackground(id, loader, versionOf) {
    try {
      const won = await call(client.set(`${keyOf(id)}:refresh`, '1', { condition: 'NX', expiration: { type: 'PX', value: lockMs } }));
      if (won === 'OK') await loadOnce(id, loader, versionOf);
    } catch (err) { stats.errors += 1; logger?.debug?.({ err: err.message, id }, 'cache refresh skipped'); }
  }

  return {
    stats: () => ({ ...stats }),

    /**
     * @param {string} id
     * @param {() => Promise<object|null>} loader   reads the source of truth; null = not found
     * @param {{ versionOf?: (value) => number, onStaleIfError?: (err) => void }} [options]
     *        versionOf: the source's version, for compare-and-set; onStaleIfError: called when an old
     *        entry is served because the loader failed (the caller marks its response degraded)
     */
    async getOrLoad(id, loader, { versionOf, onStaleIfError } = {}) {
      let raw;
      try {
        raw = await call(client.get(keyOf(id)));
      } catch {
        stats.errors += 1;                                           // fail-open
        return loadOnce(id, loader, versionOf);
      }
      if (raw) {
        const entry = JSON.parse(raw);
        if (now() < entry.fresh) { stats.hits += 1; return entry.v; }
        if (now() < entry.fresh + staleMs) {
          stats.staleHits += 1;
          refreshInBackground(id, loader, versionOf);                // not awaited
          return entry.v;
        }
        // past the stale window (the key may outlive it by clock drift, or for stale-if-error): reload
        try {
          return await loadOnce(id, loader, versionOf);
        } catch (err) {
          if (!(now() < entry.fresh + staleIfErrorMs)) throw err;     // option off, or the copy is too old
          stats.staleIfError += 1;
          onStaleIfError?.(err);
          return entry.v;
        }
      }
      stats.misses += 1;
      return loadOnce(id, loader, versionOf);
    },

    /** Write-through after the source committed: the new version replaces anything older. */
    async put(id, value, version) { await write(id, value, version); },

    /** Removes an entry (e.g. on delete). Prefer put(): a delete can be undone by a slow reader's older set. */
    async invalidate(id) {
      try { await call(client.del(keyOf(id))); } catch { stats.errors += 1; }
    },
  };
}
