-- Part 17: the outbox gets a publisher (@shopflow/messaging createOutboxPublisher).
-- seq = publication order (taken at INSERT, not created_at = transaction START time, Part 17.5);
-- attempts/last_error/failed_at = retry bookkeeping and parked poison messages (Part 17.4);
-- the trigger wakes the publisher at COMMIT (LISTEN/NOTIFY); polling remains the guarantee.

ALTER TABLE outbox ADD COLUMN seq BIGSERIAL;
ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN last_error TEXT;
ALTER TABLE outbox ADD COLUMN failed_at TIMESTAMPTZ;
DROP INDEX IF EXISTS outbox_unpublished_idx;
CREATE INDEX outbox_pending_idx ON outbox (seq) WHERE published_at IS NULL AND failed_at IS NULL;
CREATE INDEX outbox_published_at_idx ON outbox (published_at) WHERE published_at IS NOT NULL;
CREATE OR REPLACE FUNCTION outbox_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM pg_notify('outbox', ''); RETURN NULL; END $$;
CREATE TRIGGER outbox_notify AFTER INSERT ON outbox FOR EACH STATEMENT EXECUTE FUNCTION outbox_notify();
