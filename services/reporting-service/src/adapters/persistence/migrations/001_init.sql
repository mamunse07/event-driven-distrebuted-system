-- reporting_db (Part 11): a projection of ordering.order-events.v1.
-- One row per order; each event fills its own columns, so applying an event twice
-- (redelivery, replay) changes nothing — idempotent BY DESIGN, no inbox needed.
CREATE TABLE order_facts (
  order_id          TEXT        PRIMARY KEY,
  customer_id       TEXT,
  currency          CHAR(3),
  total_amount      BIGINT,
  line_count        INT,
  created_at        TIMESTAMPTZ,
  confirmed_at      TIMESTAMPTZ,
  payment_id        TEXT,
  cancelled_at      TIMESTAMPTZ,
  cancel_reason     TEXT,
  -- provenance: where in the log this row was last touched (debugging a projection = reading its log)
  last_event_id     TEXT        NOT NULL,
  last_partition    INT         NOT NULL,
  last_offset       BIGINT      NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX order_facts_confirmed_at_idx ON order_facts (confirmed_at) WHERE confirmed_at IS NOT NULL;

-- Revenue = CONFIRMED orders only, by the day they were confirmed (UTC).
CREATE VIEW daily_sales AS
SELECT (confirmed_at AT TIME ZONE 'UTC')::date AS day,
       currency,
       count(*)                AS orders,
       sum(total_amount)       AS revenue_minor
  FROM order_facts
 WHERE confirmed_at IS NOT NULL AND cancelled_at IS NULL
 GROUP BY 1, 2;
