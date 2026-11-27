# ADR-018: Idempotency — keys live with the effect (PostgreSQL), 24 h client keys, two layers, PSP webhooks + reconciliation

- **Status:** Accepted — Part 18
- **Deciders:** platform, checkout, payments
- **Related:** ADR-016 (saga), ADR-017 (outbox), `docs/architecture/idempotency.md` (the map)

## Context

Idempotency exists in ShopFlow since Part 5 (checkout key), Part 10 (inbox, payment layers) and
Part 16 (state machine). Four questions were open:

- Where should idempotency keys live? Redis was proposed as "faster".
- How long is a client key valid?
- How does payment-service learn outcomes when our own PSP call timed out?
- What deduplicates consumers when the same intent arrives with a new message id?

## Options for the key store

| | **A. PostgreSQL, same transaction as the effect** | B. Redis `SET NX PX` in front of the database |
|---|---|---|
| Latency (lab, same host) | p50 0.84 ms | p50 0.58 ms |
| Crash between claim and commit | key rolls back with the order → retry succeeds (lab: 1 order) | key stays "in progress" for its TTL → retry gets 409, client stuck (lab) |
| Key store loses data (failover, restart) | impossible to lose the key without the order (same database, same backup) | retry creates a **second order** (lab: 2 orders) |
| Extra infrastructure | none | a Redis with persistence + replication, and the dual write it brings |

## Decision

1. **Idempotency keys live in the database that holds the effect, in the same transaction.**
   Redis (Part 21) is for caches and rate limits, never the guard of a state-changing operation.
2. **Client keys (`Idempotency-Key`) are valid 24 h.**
   - After that, the key may be reused: the claim takes over an expired row.
   - An hourly purge removes expired keys.
   - A replay returns the order's **current** state with `idempotent-replayed: true`, not a stored response body.
     The client wants to know about the order, not about the old response.
3. **Two layers wherever the same intent can come with a new id:** inbox on message id, then a business key
   (unique constraint or state machine).
   - Lab: an inbox alone let 20 "charge ord_1" messages create 20 payments; `UNIQUE (order_id)` let 1.
   - Lab: increments behind an inbox were still +4.2 % off.
4. **Natural idempotency first** for consumers: upsert facts and compute aggregates (lab: 0 error with or without an inbox).
5. **Payments learn outcomes three ways**, all funnelled into one locked decision:
   - the command reply;
   - signed PayFast webhooks: HMAC over the raw body, 5 min tolerance, dedup by event id;
   - a reconciliation job for `INITIATED` payments older than 10 min.
   - **Timing rule**, asserted at worker startup: 10 min > ProcessPayment retry budget + PSP timeouts (~3.4 min).
     So no call can still be in flight for a payment that reconciliation decides.

## Consequences

- ✅ No idempotency state outside the transaction that it protects. A crash anywhere leaves both or neither.
- ✅ Every repeated operation has a named mechanism (`docs/architecture/idempotency.md`).
- ✅ Payments do not stay `INITIATED` forever, and the saga always gets an answer:
  webhook, or reconciliation within ~11 min, both inside its 15 min payment timeout.
- ❌ Idempotency tables grow with traffic and need purges (keys 24 h, inbox 14 d, webhooks 30 d).
- ❌ Reconciliation that finds no PayFast record fails the payment (`PROVIDER_ERROR`). A charge that PayFast records
  *after* that would contradict us. The timing rule makes it impossible for our own calls.
  A PayFast-side delay beyond 10 min would show up as a `mismatch` webhook (alert, human decision).
- ❌ A 24 h window means a client retry after a day creates a new order. This is documented in the API (OpenAPI description).

## When to revisit

- **A real PayFast adapter** (Part 24): check its webhook signature scheme, retry policy and lookup API against these assumptions.
- **Checkout volume makes the idempotency key insert a hotspot** (not before ~10k orders/s): partition by customer.
- **Clients need byte-identical replays** (e.g. a partner API): store the response body with the key.
