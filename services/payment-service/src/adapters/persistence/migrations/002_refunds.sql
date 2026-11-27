-- Part 16: RefundPayment — the compensation of a payment that succeeded after the saga gave up.
ALTER TABLE payments DROP CONSTRAINT payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check
  CHECK (status IN ('INITIATED', 'SUCCEEDED', 'FAILED', 'REFUNDED'));
ALTER TABLE payments
  ADD COLUMN refund_id   TEXT,
  ADD COLUMN refund_ref  TEXT,                                -- PayFast's id for the refund
  ADD CONSTRAINT payments_refund_has_ref CHECK (status <> 'REFUNDED' OR (refund_id IS NOT NULL AND refund_ref IS NOT NULL));
