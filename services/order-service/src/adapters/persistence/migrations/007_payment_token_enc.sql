-- Part 28.3 EXPAND: the PSP token moves from plaintext (payment_token) to an AES-GCM blob (payment_token_enc).
-- Only additive changes here, so release 0.27 (which knows nothing of the new column) keeps working:
--   * a NULLable column without default: a catalog-only change, no table rewrite, a lock held for milliseconds;
--   * a trigger that keeps 0.27's WIPE meaningful while both versions run (Part 28.5): 0.27 nulls
--     payment_token when the payment has an outcome but leaves payment_token_enc as it was → the encrypted
--     copy would outlive the wipe. A writer that knows the blob seals afresh (random IV), so "plaintext just
--     wiped AND blob unchanged" can only be an old-version writer → wipe the blob too.
-- CONTRACT (0.30, after every pod runs ≥ 0.29 and the backfill ran): drop payment_token and this trigger.
ALTER TABLE checkout_sagas ADD COLUMN payment_token_enc BYTEA;

CREATE FUNCTION checkout_sagas_wipe_token_enc() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.payment_token_enc := NULL;
  RETURN NEW;
END $$;

CREATE TRIGGER checkout_sagas_wipe_token_enc
  BEFORE UPDATE ON checkout_sagas
  FOR EACH ROW
  WHEN (OLD.payment_token IS NOT NULL AND NEW.payment_token IS NULL
        AND NEW.payment_token_enc IS NOT DISTINCT FROM OLD.payment_token_enc)
  EXECUTE FUNCTION checkout_sagas_wipe_token_enc();
