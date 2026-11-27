-- Part 18.3: PSP webhooks arrive at-least-once, late and out of order → dedup by PayFast's event id.
-- Kept 30 days (PayFast retries webhooks for up to 3 days; disputes reference them later).
CREATE TABLE psp_webhook_events (
  event_id     TEXT        PRIMARY KEY,
  type         TEXT        NOT NULL,
  order_id     TEXT,
  outcome      TEXT        NOT NULL,           -- applied | already_final | mismatch | unknown_payment | ignored
  payload      JSONB       NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX psp_webhook_events_received_idx ON psp_webhook_events (received_at);
-- Reconciliation scans INITIATED payments by age (index payments_initiated_idx exists since Part 10).
