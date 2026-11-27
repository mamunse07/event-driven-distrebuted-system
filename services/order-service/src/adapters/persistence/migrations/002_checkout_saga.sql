-- Part 16: the checkout saga's TECHNICAL state. The BUSINESS state is orders.status.
-- One row per order; written in the same transaction as the order and the outbox (Part 16.4).
CREATE TABLE checkout_sagas (
  order_id           TEXT        PRIMARY KEY REFERENCES orders (id),
  -- which reply the saga is waiting for; NULL = nothing (saga finished)
  awaiting           TEXT        CHECK (awaiting IN ('INVENTORY_RESERVATION', 'PAYMENT', 'INVENTORY_RELEASE', 'REFUND')),
  deadline_at        TIMESTAMPTZ,                       -- when awaiting gives up / re-sends
  attempts           INTEGER     NOT NULL DEFAULT 0,    -- re-sends of the awaited command
  correlation_id     TEXT        NOT NULL,              -- of the checkout request: one trace per saga
  -- RESTRICTED (Part 4.8): the PSP token must survive until ProcessPayment is sent, and a
  -- payment-timeout status query re-sends it. Wiped as soon as the payment has an outcome.
  payment_token      TEXT,
  -- PII: where to send the confirmation. Wiped when the saga finishes.
  contact_email      TEXT,
  reservation_lost   BOOLEAN     NOT NULL DEFAULT false, -- inventory expired it while we waited
  -- money arrived AFTER the saga gave up on the payment → refund it (Part 4.5)
  refund_payment_id  TEXT,
  refund_status      TEXT        CHECK (refund_status IN ('REQUESTED', 'DONE')),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((awaiting IS NULL) = (deadline_at IS NULL))
);
-- The timeout scheduler's only query: "whose deadline has passed?"
CREATE INDEX checkout_sagas_due_idx ON checkout_sagas (deadline_at) WHERE deadline_at IS NOT NULL;

-- Inbox (Part 10): order-service now CONSUMES events (inventory, payment replies).
CREATE TABLE processed_messages (
  consumer      TEXT        NOT NULL,
  message_id    TEXT        NOT NULL,
  message_type  TEXT        NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id)
);
CREATE INDEX processed_messages_processed_at_idx ON processed_messages (processed_at);
