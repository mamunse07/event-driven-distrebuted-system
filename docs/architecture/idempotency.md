# Idempotency in ShopFlow — the map (Part 18)

Every operation that can be repeated has a NAMED mechanism that makes the repeat harmless.
"Repeated" includes:

- client retries;
- broker redelivery;
- outbox re-sends after a crash;
- saga re-sends and status queries;
- DLQ replay;
- Kafka replay;
- PSP webhooks;
- database restores.

| Operation | Who repeats it | Dedup key | Where it is stored | Window | Mechanism |
|---|---|---|---|---|---|
| `POST /orders` (checkout) | client, gateway retry | `Idempotency-Key` (UUID) per customer + request hash | `idempotency_keys`, same tx as the order | 24 h, then purged/reusable | claim with `INSERT … ON CONFLICT`; replay = current order (`idempotent-replayed: true`); different body → 409 |
| Order saga replies | Kafka redelivery, outbox re-send | `eventId` | `processed_messages` (order) | 14 d | inbox, same tx as state + outbox |
| Order saga replies, same meaning, new id | re-sent command answered twice | (order status, reply) | `orders.status` | forever | state machine: a reply that does not fit the state is a no-op |
| `ReserveInventory` / `Release…` / `Commit…` | RabbitMQ redelivery, saga re-send | `messageId`; then `(order, sku)` | inbox; `reservations` PK; `stock_movements` one SALE per (order, sku) | 14 d; forever | inbox + domain (`hasReservation`, unique SALE index) |
| `ProcessPayment` | RabbitMQ redelivery, saga status query, DLQ replay | `messageId`; `order_id` | inbox; `payments.order_id UNIQUE` | 14 d; forever | Part 10.7 three layers + PSP idempotency key = orderId |
| PayFast charge / refund | our retries | `orderId` / `refund:<orderId>` | PayFast | PayFast's window | provider-level idempotency |
| PayFast webhooks | PayFast (at-least-once) | PayFast `event.id` | `psp_webhook_events` PK | 30 d | dedup table + payment state (`already_final`) |
| Reconciliation | every minute | payment state | `payments` | — | only acts on `INITIATED`, under the row lock |
| Outbox publish | publisher crash between send and mark | — | — | — | at-least-once by design; consumers dedup |
| `NotificationRequested` | saga, RabbitMQ | `notificationId` (`ntf_<order>_<kind>`) | provider | provider's window | deterministic id → provider dedups |
| Projections (reporting, search) | Kafka redelivery, full replay | `orderId` / `productId` + version | the projection rows | forever | natural idempotency: column-owning upsert, compare-and-set (Part 12) |
| Catalog → inventory stock rows | Kafka redelivery | `sku` | `stock_items` PK | forever | `ON CONFLICT DO NOTHING` |

## Rules

1. **Key and effect in the same transaction**, in the database that holds the effect (ADR-018).
2. **Two layers where the same intent can arrive with a new id:** the message id (inbox), then the business key
   (unique constraint or state machine). An inbox alone lets "same meaning, new id" through (Part 18 lab: +4.2 %).
3. **Retention ≥ the longest way a duplicate can still arrive.** Write the window down; purge after it.
4. **Prefer natural idempotency** (set state, upsert facts, compute aggregates) over guarding increments.
