-- Idempotent consumer (Part 8.5): one row per (consumer, message) ever processed.
-- Same DDL as PROCESSED_MESSAGES_DDL in @shopflow/messaging.
CREATE TABLE processed_messages (
  consumer      TEXT        NOT NULL,
  message_id    TEXT        NOT NULL,
  message_type  TEXT        NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id)
);
CREATE INDEX processed_messages_processed_at_idx ON processed_messages (processed_at);
