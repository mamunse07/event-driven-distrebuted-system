# ADR-009: Event Sourcing — not for orders or payments; inventory keeps a ledger as its source of truth

- **Status:** Accepted — Part 20 (number reserved in the Part 0 roadmap)
- **Deciders:** platform, checkout, fulfilment
- **Related:** ADR-008 (CQRS without event sourcing), ADR-017 (outbox), `labs/part-20/` (the measurements)

## Context

ADR-008 kept every write model state-based. Two arguments for event sourcing came up since:

- **History.** The order timeline (Part 19) only starts at Part 19; orders placed before have one entry.
  Event-sourced orders would have the full history from day one.
- **Stock audits.** "How many MUG-BLUE did we have on 1 October?" Finance asks this at every stock-take.

Part 20 built a minimal PostgreSQL event store and an event-sourced stock item (`labs/part-20/lib/`), and measured.

## What the labs showed

| Topic | Measured (PostgreSQL 16, one host) |
|---|---|
| Optimistic concurrency | 30 concurrent reservations of 10 units: reload + decide again → exactly 10 (12–13 conflicts retried). Retrying only the append → **30 accepted, 3× oversold** |
| State rebuild per command | p50 0.4 ms (10 events), 4.8 ms (1 000), **58 ms (10 000)** |
| Snapshots | 10 000 events: 57 ms → 0.8 ms with a snapshot; a snapshot with a stale schema is ignored → 57 ms again |
| Global log for projections | naive `position > checkpoint`: **~55 % of events never seen** (8 writers); gap-safe `(xid, position) < pg_snapshot_xmin`: 0 lost, lag p99 ~20 ms — but **one 3 s transaction anywhere stalls every projection 3 s** |
| Projection rebuild | 100 000 events → read model in 1.8 s (~55 000 events/s); blue/green swap 0.7 ms |
| Schema evolution | without upcasters: `NaN` (renamed field) or a **silently wrong** stock (renamed type skipped); upcasting on read costs ~6 % on load |

## Options

| | A. Event-source orders | B. Event-source inventory (event store) | **C. Inventory: ledger as source of truth, state as its snapshot** | D. No change |
|---|---|---|---|---|
| Stock audit "as of T" | — | yes | yes (`SUM(delta) WHERE created_at <= T`) | no |
| Rewrite needed | order-service persistence, saga, timeline, all tests | inventory persistence, reservations, sweeper | none: `stock_movements` exists since Part 6 | none |
| Concurrency model | expected version (new to the team) | expected version | row lock (unchanged, Part 3) | unchanged |
| New operational duties | event store, gap-safe subscriptions, snapshots, upcasters, GDPR erasure | same | one hourly check | none |
| Order history before Part 19 | still lost (no events were ever stored) | — | — | — |

## Decision

1. **No event sourcing for orders or payments.** The history problem is solved by the timeline (ADR-008).
   - Event-sourcing orders now would not recover the lost past: those events were never stored.
   - Orders and payments hold personal data, which append-only storage makes hard to erase (GDPR, Part 24).
2. **Inventory: the movement ledger (`stock_movements`) is the source of truth for `on_hand`**; `stock_items.on_hand` is a
   **synchronous snapshot** of it, written in the same transaction (as since Part 6).
   - Every change of `on_hand` has a movement; no movement is ever updated or deleted.
   - The worker checks every hour that `on_hand = SUM(delta)` per SKU. A mismatch is an error log and an alert, never an
     automatic repair (runbook: `tools/stock-ledger.js`).
   - Temporal queries ("on hand at T") fold the ledger: `stock.onHandAt()`, `tools/stock-ledger.js --sku --at`.
   - Reservations stay state (they are short-lived and expire), as does the row lock for concurrency.
3. **The event store in `labs/part-20/lib/` is teaching material, not a ShopFlow package.** If a future aggregate needs event
   sourcing, its rules are written down: expected version and re-decide on conflict; gap-safe global reads; snapshots with a
   schema version; upcasters as tested pure functions; a projection checkpoint in the projection's transaction.

## Consequences

- ✅ Stock audits as of any time, from data that already exists, with no rewrite.
- ✅ A manual `UPDATE stock_items` (the classic "quick fix") is detected within an hour (test: `ledger` 3 vs `on_hand` 8).
- ✅ No new consistency model for the team; no event store to operate.
- ❌ The ledger check scans all movements: ~110 ms for 1 M movements over 5 000 SKUs (measured). At ~100 M movements, check
  per day partition or keep running totals per day.
- ❌ `onHandAt()` uses `created_at` = transaction start time. Two movements in one transaction share it; fine for audits,
  not an ordering key.
- ❌ Order history before Part 19 stays lost. That is the price of having chosen state, and it is why history matters on day one.

## When to revisit

- **A domain whose history *is* the business** arrives (a wallet or store credit, loyalty points): event sourcing or a
  double-entry ledger from its first day.
- **Inventory needs to answer "why" beyond the ledger** (every reservation, release and expiry as audit, not only
  `on_hand` changes): event-source the stock item (option B), using the rules in decision 3.
- **The ledger check finds mismatches more than once a quarter:** a write path is missing movements; fix it, and consider a
  deferred constraint trigger that enforces the rule inside the transaction.
