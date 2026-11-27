/**
 * Part 20 — a minimal PostgreSQL event store, for the labs. NOT a ShopFlow package: no service
 * uses event sourcing (ADR-009). It is small on purpose, so every line can be read in the book.
 *
 *   append(streamId, expectedVersion, events)   optimistic concurrency via UNIQUE (stream_id, version)
 *   load(streamId, { fromVersion, toVersion })  one stream, in order, upcast on read
 *   readAll({ after, limit })                   the global log for projections — gap-safe (see below)
 *   saveSnapshot / loadSnapshot                 state at a version, with a snapshot schema version
 *
 * Gap safety: `position` is a BIGSERIAL. Sequence numbers are handed out at INSERT time, but rows
 * become visible at COMMIT time — so position 41 can become visible AFTER 42. A subscriber that
 * remembers "last position = 42" never sees 41. readAll() therefore orders by the inserting
 * transaction id (xid8) and only returns rows whose transaction is older than every transaction
 * still running (pg_snapshot_xmin): nothing can appear "behind" the checkpoint any more.
 */
export class ConcurrencyError extends Error {
  constructor(streamId, expectedVersion) {
    super(`stream ${streamId}: expected version ${expectedVersion} is stale`);
    this.name = 'ConcurrencyError';
    this.streamId = streamId;
  }
}

export const EVENT_STORE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS es_events (
    position        BIGSERIAL   PRIMARY KEY,
    tx_id           xid8        NOT NULL DEFAULT pg_current_xact_id(),
    stream_id       TEXT        NOT NULL,
    version         INTEGER     NOT NULL CHECK (version >= 1),
    type            TEXT        NOT NULL,
    schema_version  INTEGER     NOT NULL DEFAULT 1,
    data            JSONB       NOT NULL,
    metadata        JSONB       NOT NULL DEFAULT '{}',
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (stream_id, version)
  );
  CREATE INDEX IF NOT EXISTS es_events_global_idx ON es_events (tx_id, position);
  CREATE TABLE IF NOT EXISTS es_snapshots (
    stream_id       TEXT        PRIMARY KEY,
    version         INTEGER     NOT NULL,
    schema_version  INTEGER     NOT NULL,
    state           JSONB       NOT NULL,
    taken_at        TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS es_checkpoints (
    subscription    TEXT        PRIMARY KEY,
    tx_id           xid8        NOT NULL,
    position        BIGINT      NOT NULL
  );`;

/**
 * @param {import('pg').Pool} pool
 * @param {{ upcasters?: Record<string, (e: {type: string, schemaVersion: number, data: object}) => {type: string, schemaVersion: number, data: object}> }} [options]
 *        upcasters keyed by "<type>@<schemaVersion>"; applied repeatedly until no upcaster matches.
 */
export function createEventStore(pool, { upcasters = {} } = {}) {
  function upcast(e) {
    let cur = e;
    for (let guard = 0; guard < 20; guard += 1) {
      const up = upcasters[`${cur.type}@${cur.schemaVersion}`];
      if (!up) return cur;
      cur = { ...cur, ...up(cur) };
    }
    throw new Error(`upcaster loop for ${e.type}@${e.schemaVersion}`);
  }
  const fromRow = (r) => upcast({
    position: Number(r.position), txId: r.tx_id, streamId: r.stream_id, version: r.version,
    type: r.type, schemaVersion: r.schema_version, data: r.data, metadata: r.metadata, recordedAt: r.recorded_at,
  });

  return {
    async init() { await pool.query(EVENT_STORE_SCHEMA); },

    /**
     * Appends events after `expectedVersion` (0 = new stream). Throws ConcurrencyError when another
     * writer appended first — the caller reloads, decides again and retries.
     * Pass `db` (a client inside BEGIN) to append in the caller's transaction.
     */
    async append(streamId, expectedVersion, events, { db = pool } = {}) {
      if (events.length === 0) return expectedVersion;
      try {
        await db.query(
          `INSERT INTO es_events (stream_id, version, type, schema_version, data, metadata)
           SELECT $1, $2::int + ord, t, sv, d, m
             FROM unnest($3::text[], $4::int[], $5::jsonb[], $6::jsonb[]) WITH ORDINALITY AS x(t, sv, d, m, ord)`,
          [streamId, expectedVersion, events.map((e) => e.type), events.map((e) => e.schemaVersion ?? 1),
            events.map((e) => JSON.stringify(e.data)), events.map((e) => JSON.stringify(e.metadata ?? {}))],
        );
      } catch (err) {
        if (err.code === '23505') throw new ConcurrencyError(streamId, expectedVersion);
        throw err;
      }
      return expectedVersion + events.length;
    },

    async load(streamId, { fromVersion = 1, toVersion = 2 ** 31 - 1 } = {}) {
      const { rows } = await pool.query(
        `SELECT * FROM es_events WHERE stream_id = $1 AND version BETWEEN $2 AND $3 ORDER BY version`,
        [streamId, fromVersion, toVersion]);
      return rows.map(fromRow);
    },

    /** Global log after a checkpoint {txId, position}; only rows of transactions that can no longer be overtaken. */
    async readAll({ after = { txId: '0', position: 0 }, limit = 1000, gapSafe = true } = {}) {
      const { rows } = gapSafe
        ? await pool.query(
          `SELECT * FROM es_events
            WHERE (tx_id, position) > ($1::xid8, $2::bigint)
              AND tx_id < pg_snapshot_xmin(pg_current_snapshot())
            ORDER BY tx_id, position LIMIT $3`, [after.txId, after.position, limit])
        : await pool.query(                                                  // the naive version, for the lab
          'SELECT * FROM es_events WHERE position > $1 ORDER BY position LIMIT $2', [after.position, limit]);
      return rows.map(fromRow);
    },

    async saveSnapshot(streamId, version, schemaVersion, state) {
      await pool.query(
        `INSERT INTO es_snapshots (stream_id, version, schema_version, state) VALUES ($1, $2, $3, $4)
         ON CONFLICT (stream_id) DO UPDATE SET version = EXCLUDED.version, schema_version = EXCLUDED.schema_version,
                state = EXCLUDED.state, taken_at = now()
         WHERE es_snapshots.version < EXCLUDED.version`, [streamId, version, schemaVersion, JSON.stringify(state)]);
    },

    async loadSnapshot(streamId) {
      const { rows: [r] } = await pool.query('SELECT version, schema_version, state FROM es_snapshots WHERE stream_id = $1', [streamId]);
      return r ? { version: r.version, schemaVersion: r.schema_version, state: r.state } : null;
    },

    async getCheckpoint(subscription) {
      const { rows: [r] } = await pool.query('SELECT tx_id::text AS tx_id, position FROM es_checkpoints WHERE subscription = $1', [subscription]);
      return r ? { txId: r.tx_id, position: Number(r.position) } : { txId: '0', position: 0 };
    },

    /** Store the checkpoint in the SAME transaction as the projection's writes (db = that client). */
    async saveCheckpoint(db, subscription, { txId, position }) {
      await db.query(
        `INSERT INTO es_checkpoints (subscription, tx_id, position) VALUES ($1, $2::xid8, $3)
         ON CONFLICT (subscription) DO UPDATE SET tx_id = EXCLUDED.tx_id, position = EXCLUDED.position`,
        [subscription, String(txId), position]);
    },
  };
}
