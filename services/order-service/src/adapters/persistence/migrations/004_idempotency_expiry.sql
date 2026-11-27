-- Part 18.2: an Idempotency-Key is a promise for a WINDOW, not forever.
-- Within expires_at a retry returns the original order; after it the key may be reused, and an
-- hourly purge removes it. 24 h: clients retry within seconds to minutes; a day covers an app
-- that was offline overnight. Existing rows get 24 h from now.
ALTER TABLE idempotency_keys ADD COLUMN expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours';
ALTER TABLE idempotency_keys ALTER COLUMN expires_at DROP DEFAULT;
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);
