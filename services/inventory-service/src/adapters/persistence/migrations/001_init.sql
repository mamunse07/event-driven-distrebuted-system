-- inventory_db: owned exclusively by inventory-service.

CREATE TABLE stock_items (
  sku         TEXT        PRIMARY KEY,
  product_id  TEXT        NOT NULL,                  -- replicated from catalog events
  on_hand     INTEGER     NOT NULL CHECK (on_hand >= 0),
  version     BIGINT      NOT NULL DEFAULT 0,        -- bumps on every change; ships in StockLevelChanged
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Invariant "reserved <= on_hand" spans two tables, so no CHECK can express it:
-- it is enforced by the StockItem aggregate under a row lock (FOR UPDATE).
CREATE TABLE reservations (
  order_id    TEXT        NOT NULL,
  sku         TEXT        NOT NULL REFERENCES stock_items (sku),
  quantity    INTEGER     NOT NULL CHECK (quantity > 0),
  expires_at  TIMESTAMPTZ NOT NULL,                  -- safety net (Part 4.5): swept in Part 16
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, sku)
);
CREATE INDEX reservations_sku_idx ON reservations (sku);
CREATE INDEX reservations_expires_idx ON reservations (expires_at);

-- Append-only audit trail of every on_hand change (BR-7)
CREATE TABLE stock_movements (
  id          UUID        PRIMARY KEY,
  sku         TEXT        NOT NULL REFERENCES stock_items (sku),
  delta       INTEGER     NOT NULL CHECK (delta <> 0),
  reason      TEXT        NOT NULL CHECK (reason IN ('RECEIVED', 'DAMAGED', 'CORRECTION', 'SALE')),
  order_id    TEXT,
  actor       TEXT        NOT NULL,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_sku_idx ON stock_movements (sku, created_at DESC);
-- A sale is recorded at most once per order line: this also makes CommitReservation idempotent.
CREATE UNIQUE INDEX stock_movements_one_sale_per_line ON stock_movements (order_id, sku) WHERE reason = 'SALE';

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
