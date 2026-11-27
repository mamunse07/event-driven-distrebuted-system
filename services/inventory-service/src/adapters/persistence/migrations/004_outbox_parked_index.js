// Part 27.1: outboxBacklog() (every worker's /health/ready) counted PARKED rows with a full scan of the
// outbox (2 M rows: 194 ms and ~330 MB of buffers per probe). A tiny partial index makes it an index scan.
// CONCURRENTLY: no write lock on the outbox while it builds (checkouts keep flowing), and so no
// transaction. Part 27 wrote this as a .sql file with a marker comment; Part 28 (node-pg-migrate): .js.
import { createIndexConcurrently } from '@shopflow/postgres';

export const up = async (pgm) => {
  pgm.noTransaction();
  await createIndexConcurrently(pgm, 'outbox_parked_idx', 'ON outbox (seq) WHERE failed_at IS NOT NULL');
};
export const down = false;      // forward-only (Part 28.6)
