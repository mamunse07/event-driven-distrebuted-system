# Checkout saga — definition (Part 15.5)

The checkout spans three services and an external payment provider. It is a **saga**: a sequence
of local ACID transactions, each published through the outbox, each undone by a compensation or
pushed forward by retries. The order aggregate's status *is* the saga state
(`services/order-service/src/domain/order-status.js`); the technical state (what is awaited, until
when) is `checkout_sagas`. Orchestrator: `services/order-service/src/application/checkout-saga.js`
(Part 16, ADR-016).

| # | Step (local transaction) | Service | Message | Kind | If it fails | Compensation |
|---|---|---|---|---|---|---|
| 1 | Place order → `PENDING` | order | emits `OrderCreated` | compensatable | 4xx to the client, nothing to undo | `OrderCancelled` (status `CANCELLED`) |
| 2 | Reserve stock | inventory | `ReserveInventory` → `InventoryReserved` / `InventoryReservationFailed` | compensatable | cancel order | `ReleaseInventory` |
| 3 | Charge card | payment (+ PayFast) | `ProcessPayment` → `PaymentSucceeded` / `PaymentFailed` | **pivot** | decline → compensate 2, 1 · unknown outcome → retry, same idempotency key | `RefundPayment`, used only by a later business process (returns), never by this saga |
| 4 | Commit reservation (stock sold) | inventory | `CommitReservation` | retriable | retry until success (long budget, Part 10) | — |
| 5 | Confirm order → `CONFIRMED` | order | emits `OrderConfirmed` | retriable | retry | — |
| 6 | Notify customer | notification | `NotificationRequested` | retriable | retry, then DLQ; never blocks the order | — |

## Rules

- **Before the pivot: backward recovery.** Any failure in 1–3 compensates the completed steps in reverse order.
- **After the pivot: forward recovery only.** Once money moved, the saga must reach `CONFIRMED`.
  Every later step is idempotent and retried. A step that "cannot" succeed is an incident (DLQ alert), not a rollback.
- **Every step and every compensation is idempotent** (inbox, Part 10; idempotency keys, Part 10.7).
- **Compensations are business actions, not rollbacks.** `ReleaseInventory` makes stock available
  again. It does not erase history: the reservation and its release are both recorded.
- **Lack of isolation is accepted and countered:**
  - *Semantic lock:* `PENDING` / `AWAITING_PAYMENT` orders are shown as "processing". Reserved stock is not sellable.
  - *Reservation TTL:* every reservation has `expires_at` (20 min, Part 4.5). inventory-service's
    sweeper releases expired ones with `InventoryReleased { reason: RESERVATION_EXPIRED }`; a payment
    that succeeds after that is refunded, never confirmed.
  - *No lost updates:* stock changes happen under a row lock (`SELECT … FOR UPDATE`, what
    inventory-service does) or as a conditional relative update, never as an unlocked
    read-then-write (Part 15.1).
- **Timeouts** (Part 4.5, implemented in Part 16.5):

| Awaiting | Deadline | On timeout |
|---|---|---|
| `INVENTORY_RESERVATION` | 30 s | re-send `ReserveInventory` (×3), then `CANCELLED (INVENTORY_TIMEOUT)` + safety `ReleaseInventory` |
| `PAYMENT` | 15 min | status query (re-send `ProcessPayment`), +1 min grace, then `CANCELLING (PAYMENT_TIMEOUT)` + `ReleaseInventory` |
| `INVENTORY_RELEASE` | 30 s | re-send forever, backoff ×2 up to 10 min; ≥ 5 attempts = incident |
| `REFUND` | 30 s | same as release |

- **Late replies:** a reservation that arrives after the cancel is released; a payment that arrives after the cancel is refunded.
