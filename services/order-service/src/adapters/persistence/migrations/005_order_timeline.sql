-- Part 19.4: the order's HISTORY, a read model the write model does not keep (orders.status is
-- only the current state). Written in the SAME transaction as every state change (synchronous
-- projection): the customer who just paid sees "CONFIRMED" in the timeline on the next request.
CREATE TABLE order_timeline (
  id           BIGSERIAL   PRIMARY KEY,                -- order of entries within an order
  order_id     TEXT        NOT NULL REFERENCES orders (id),
  status       TEXT        NOT NULL,                   -- order status, or REFUND_REQUESTED / REFUNDED
  reason       TEXT,
  occurred_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX order_timeline_order_idx ON order_timeline (order_id, id);
-- Orders placed before Part 19 get one entry: their current status (their past was never recorded).
INSERT INTO order_timeline (order_id, status, reason, occurred_at)
  SELECT id, status, cancellation_reason, updated_at FROM orders ORDER BY created_at;
