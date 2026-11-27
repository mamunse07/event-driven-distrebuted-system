-- payment_db (Part 10). One payment per order; INITIATED is committed BEFORE the PSP call.
CREATE TABLE payments (
  id              TEXT        PRIMARY KEY,
  order_id        TEXT        NOT NULL UNIQUE,         -- the domain idempotency key
  amount          BIGINT      NOT NULL CHECK (amount > 0),
  currency        CHAR(3)     NOT NULL,
  status          TEXT        NOT NULL CHECK (status IN ('INITIATED', 'SUCCEEDED', 'FAILED')),
  provider_ref    TEXT,
  failure_reason  TEXT,
  created_at      TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL,
  CHECK (status <> 'SUCCEEDED' OR provider_ref IS NOT NULL)
);
-- Reconciliation (Part 18) scans payments stuck in INITIATED
CREATE INDEX payments_initiated_idx ON payments (created_at) WHERE status = 'INITIATED';

-- NOTE: no payment token column. The token is RESTRICTED data (Part 4.8) and single-use;
-- a redelivered command still carries it, so it never needs to be stored.

CREATE TABLE outbox (
  id            UUID        PRIMARY KEY,
  kind          TEXT        NOT NULL CHECK (kind IN ('event', 'command')),
  destination   TEXT        NOT NULL,
  routing_key   TEXT        NOT NULL,
  message_type  TEXT        NOT NULL,
  envelope      JSONB       NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished_idx ON outbox (created_at) WHERE published_at IS NULL;

CREATE TABLE processed_messages (
  consumer      TEXT        NOT NULL,
  message_id    TEXT        NOT NULL,
  message_type  TEXT        NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id)
);
CREATE INDEX processed_messages_processed_at_idx ON processed_messages (processed_at);
