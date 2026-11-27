# Read models in ShopFlow — which query is answered from where (Part 19)

CQRS here means one thing: **a query that the write model answers badly gets its own model.**
It does not mean event sourcing (Part 20), and it does not mean "every service has two databases".
Most queries stay on the write model.

| Query | Who asks | Served from | Consistency | Why this model |
|---|---|---|---|---|
| `GET /orders` ("my orders", newest first) | customer | order-service **write model** (`orders`, index `(customer_id, created_at DESC)`) | strong, read-your-writes | the write model was designed for it (lab: p50 ~0.9 ms at 200k orders) |
| `GET /orders/:id` | customer, support | order-service write model | strong | same row the saga writes |
| `GET /orders/:id/timeline` | customer, support | order-service `order_timeline` — **synchronous read model**, appended in the same transaction as every status change | strong | history is not derivable from `orders.status`; same tx → never lags |
| `GET /search?q=&category=&minPrice=&maxPrice=&inStock=&sort=&cursor=` | storefront | search-service `products` documents (MongoDB) — **asynchronous read model** from `catalog.product-events.v1` + `inventory.stock-events.v1` | eventual (lab: lag p50 ~10 ms, p99 ~20 ms on one host; seconds under load or during a consumer outage) | joins two services' data; neither write model can answer it |
| SKU / daily sales, revenue | merchandising, finance | reporting-service (asynchronous, Part 12) | eventual (minutes acceptable) | aggregates over all orders; on the write model 37 ms and growing |
| Admin: payments stuck `INITIATED` | operations | payment-service write model (`tools/`, reconciliation) | strong | operational truth must not lag |

## Rules

1. **Start on the write model.** Add an index before a read model (lab: index 37 → 6 ms; read model → 0.2 ms).
   A read model is justified when the query needs data from **other services**, a **different shape**
   (aggregates, full-text, history), or **different scaling** than the writes.
2. **Synchronous read model** (same database, same transaction) when the data is the service's own and the
   reader needs read-your-writes. Example: `order_timeline`.
3. **Asynchronous read model** (events → projection) when the data comes from several services or must
   scale independently. Every one of these:
   - is filled only by its projection (one writer) and is **rebuildable** from the topics (replay);
   - is idempotent per event (version compare-and-set or upsert, see `idempotency.md`);
   - exposes the version it reflects (`productVersion`) so callers and tests can see staleness;
   - has lag monitoring (consumer lag, Part 12) and an alert.
4. **Never read your own write from an asynchronous model.** Right after a command the client reads from the
   write model (or the command's response). Lab: 200 / 200 reads straight after commit missed the order in the
   async model; 0 / 200 on the write model.
5. **A read model never feeds a decision that changes state.** Checkout prices come from product-service
   (sync, Part 7), not from search. Stock is reserved by inventory-service, not decided by `inStock`.
