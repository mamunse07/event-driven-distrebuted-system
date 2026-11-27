# ADR-003: Seat holds and orders in one transaction, with short holds during an on-sale

- **Status:** Accepted — Appendix C (EventPass reference answer)
- **Deciders:** commerce
- **Related:** ADR-001, `../../capacity.js`, ShopFlow (checkout saga, Part 16; failure handling, Part 38), ShopFlow Part 27.5 (hot rows)

## Context

A seat is unique: the unit of contention is one row per seat, 60 000 rows for a stadium. Little's law on the brief's
numbers: 40 admitted shoppers/s × 2.5 seats × a 10-minute hold = 60 000 seats held at once — the whole stadium shown
"sold out" while half the holds never buy. "Best available" allocation concentrates requests on the best section's rows.

## Decision

1. **Hold = one local transaction in commerce-core:** `UPDATE seats SET hold_id = $1, held_until = now() + $2 WHERE id =
   ANY($3) AND status = 'free' AND (held_until IS NULL OR held_until < now())`; for best available: select candidates
   with `FOR UPDATE SKIP LOCKED` inside the chosen section, so concurrent shoppers take different seats instead of
   waiting on the same rows.
2. **Hold length per sale:** 10 minutes normally, **4 minutes during an on-sale** (24 000 seats held at once, 40 %).
3. **Order = the same database:** creating the order from a hold is a local transaction; the only remote step is the
   payment (ProcessPayment → PaymentSucceeded/Failed), with a deadline and a status query (ShopFlow: checkout saga, Part 16).
4. **Idempotency by effect:** a payment reply confirms only if the hold is still the order's hold; a late success after
   release is refunded (ShopFlow: failure handling, Part 38).
5. **Resale is the same mechanism:** the seller's ticket is a seat with `status = 'listed'`; a buyer's hold and order
   take it like any seat; on payment success one transaction marks the seat sold to the buyer and the seller's
   ticket `transferred`. access-service, consuming that OrderConfirmed, issues the buyer's ticket and puts the
   seller's on the next deny list (EventPass ADR-005). The fan sees one step; the gate sees the old ticket revoked.

## Alternatives considered

- **Holds in Redis:** fast, but the hold is the right to buy a unique seat — a lost hold is a seat sold twice (ShopFlow: Redis is never a source of truth, Part 21).
- **A saga between an inventory service and an order service:** the cross-service failure modes of ShopFlow Part 38.1, for no team boundary.
- **Optimistic version numbers per seat:** retries under contention; SKIP LOCKED avoids the contention instead.

## Consequences

- A sell-out shows true availability within one hold length.
- 20 orders/s and 40 holds/s are small for PostgreSQL; the risk is lock waits on popular sections, measured below.

## Revisit when

- Hold transaction p99 above 200 ms at an on-sale, or lock waits above 5 % of holds → partition seat allocation per section.
- Abandoned holds above 60 % of holds → shorter on-sale holds (3 min), measured against completed orders.
