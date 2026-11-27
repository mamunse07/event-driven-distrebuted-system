# ADR-008: CQRS — read models only where the write model fails a query; no event sourcing

- **Status:** Accepted — Part 19 (number reserved in the Part 0 roadmap). Amended by ADR-035 (Part 38.16: full-state events win by version, deltas apply only on version − 1)
- **Deciders:** platform, storefront, checkout
- **Related:** ADR-009 (event sourcing, Part 20), ADR-017 (outbox), ADR-018 (idempotency), `docs/architecture/read-models.md`

## Context

Three query needs came up:

- the storefront needs product search with category, price and stock filters. The data lives in two services
  (product, inventory); search-service has indexed it since Part 11, but no API served it;
- customers and support need an order's **history** (`PENDING → AWAITING_PAYMENT → …`).
  `orders.status` holds only the current state;
- merchandising wants sales per SKU. On order-service's schema with 200k orders this is a 37 ms join.

The proposal on the table was "CQRS everywhere": every service with a separate read database fed by events.

## Options

| | A. Everything on the write models | **B. Read models per query, chosen by need** | C. CQRS everywhere (read DB per service) |
|---|---|---|---|
| Search across product + inventory | impossible without sync fan-out | search-service documents (async) | same |
| Order history | not stored | `order_timeline`, same tx (sync) | async projection, lags |
| "My orders" after checkout | read-your-writes | read-your-writes (write model) | lab: 200/200 reads miss the new order |
| Extra moving parts | none | one projection per async model | a projection, lag alert and rebuild per service |

## Decision

1. **B.** A query gets a read model only if the write model cannot answer it well **after indexing**:
   cross-service data, a different shape, or different scaling. The query → model map is
   `docs/architecture/read-models.md` and is updated with every new query endpoint.
2. **Synchronous read model** (same transaction) for a service's own derived data that readers expect to be
   current: `order_timeline` (migration `005`).
3. **Asynchronous read models** for cross-service data: search-service (`GET /search`, port 3009,
   `readPreference: secondaryPreferred`, `cache-control: max-age=30`) and reporting-service.
   Each is single-writer, idempotent, rebuildable by replay, versioned (`productVersion`) and lag-alerted.
4. **Read-your-writes:** after a command, clients read from the write model. Nothing in the checkout path reads an
   asynchronous model.
5. **No event sourcing.** The write models stay state-based; events come from the outbox. Event sourcing is a
   separate decision (ADR-009, Part 20).

## Consequences

- ✅ Search answers a query no single service can, without sync calls (search-service has `syncDependencies: []`).
- ✅ Timeline is exact for orders created from Part 19 on and never lags.
- ✅ "My orders" and checkout keep strong consistency.
- ❌ Search shows stale prices and stock for the length of the lag (lab: ~10 ms on one host;
  minutes during a consumer outage). Checkout re-prices from product-service (Part 7), so stale search never
  changes what a customer pays.
- ❌ The timeline backfill has one row per existing order (its status at migration time); older history is lost.
- ❌ The MongoDB `searchDocs` path is untested in this repo (no MongoDB in CI yet). The test suite runs it when
  `MONGO_URL` is set.

## When to revisit

- **Search relevance** (stemming, typo tolerance, facets) outgrows name regexes: move the read model to
  OpenSearch. The projection stays; only the store changes.
- **Timeline needs data from other services** (e.g. carrier shipment scans): make it an async model then,
  and keep the order statuses from the same tx.
- **Event sourcing for orders** (Part 20) would make projections the only read path. Re-evaluate this ADR then.
