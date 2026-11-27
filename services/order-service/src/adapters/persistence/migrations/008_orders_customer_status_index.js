// Part 36.3: GET /orders?status= is a new filter, and every filter of a list API gets an index that covers it.
// Without one, the keyset scan for a RARE status reads the customer's whole history to fill one page
// (labs/part-36/pagination-lab.js: 100 000 orders, status with no rows → 500 000 rows read, 26 ms; with
// this index: 0 rows, 0.04 ms). The existing (customer_id, created_at, id) index keeps serving the
// unfiltered list. CONCURRENTLY: no write lock on orders while it builds.
import { createIndexConcurrently } from '@shopflow/postgres';

export const up = async (pgm) => {
  pgm.noTransaction();
  await createIndexConcurrently(pgm, 'orders_customer_status_created_idx', 'ON orders (customer_id, status, created_at DESC, id DESC)');
};
export const down = false;      // forward-only (Part 28.6)
