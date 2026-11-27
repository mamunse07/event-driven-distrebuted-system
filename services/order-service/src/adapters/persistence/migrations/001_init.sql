-- order_db: owned exclusively by order-service.

CREATE TABLE orders (
  id                   TEXT        PRIMARY KEY,
  customer_id          TEXT        NOT NULL,
  currency             CHAR(3)     NOT NULL,
  status               TEXT        NOT NULL,
  total_minor          BIGINT      NOT NULL CHECK (total_minor >= 0),
  shipping_address     JSONB       NOT NULL,           -- PII snapshot
  cancellation_reason  TEXT,
  payment_id           TEXT,
  version              INTEGER     NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- "My orders", newest first, keyset pagination
CREATE INDEX orders_customer_created_idx ON orders (customer_id, created_at DESC, id DESC);

CREATE TABLE order_lines (
  order_id          TEXT    NOT NULL REFERENCES orders (id),
  sku               TEXT    NOT NULL,
  product_name      TEXT    NOT NULL,
  unit_price_minor  BIGINT  NOT NULL,
  quantity          INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, sku)
);

-- Checkout idempotency (Part 18 extends: expiry, cleanup)
CREATE TABLE idempotency_keys (
  customer_id      TEXT        NOT NULL,
  idempotency_key  TEXT        NOT NULL,
  request_hash     TEXT        NOT NULL,
  -- the key is claimed BEFORE the order row exists in the same transaction,
  -- so the FK is checked at COMMIT time
  order_id         TEXT        NOT NULL REFERENCES orders (id) DEFERRABLE INITIALLY DEFERRED,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, idempotency_key)
);

-- Transactional outbox (publisher arrives in Part 17)
CREATE TABLE outbox (
  id            UUID        PRIMARY KEY,                 -- = eventId / messageId
  kind          TEXT        NOT NULL CHECK (kind IN ('event', 'command')),
  destination   TEXT        NOT NULL,                    -- Kafka topic or RabbitMQ exchange
  routing_key   TEXT        NOT NULL,                    -- Kafka partition key or RabbitMQ routing key
  message_type  TEXT        NOT NULL,
  envelope      JSONB       NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished_idx ON outbox (created_at) WHERE published_at IS NULL;
