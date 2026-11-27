# Postmortem: one poison reply blocked a saga partition — 14 orders "awaiting payment" (Part 39 lab)

**Status:** final · **Severity:** SEV3 · **Authors:** checkout on-call · **Reviewed by:** platform
**Note:** this incident was INJECTED by `labs/part-38/failure-lab.js poison-reply` on real ShopFlow processes (Part 39.2).
Times are lab seconds from the start of traffic, NOT time-compressed: production would see the same seconds.

## Summary

At t=15.5 s a `PaymentSucceeded` without `paymentId` was published to `payments.payment-events.v1` (key
`ord_poison`, partition 11). The checkout saga's reply consumer is blocking by design (ADR-014): since Part 38.18 it
rejects a payload that breaks its contract as poison, so partition 11 stopped. Every order whose replies hash to
partition 11 waited in "awaiting payment" — 14 of 241 at the worst moment — although PayFast had charged them. All
other partitions kept flowing. At t=75 s on-call stopped the order workers, skipped exactly that record
(`tools/kafka-skip.js`) and started the workers; 1 s after traffic ended all 241 orders were confirmed.

## Impact

| | |
|---|---|
| Customers saw | "awaiting payment" for up to 59 s, with the charge already on their bank app |
| Orders | 14 delayed (those on partition 11), 0 lost, 0 charged twice, 241 / 241 confirmed at the end |
| Money | correct: every delayed order had exactly one SUCCEEDED payment; nothing to refund |
| Other customers | unaffected (11 of 12 partitions) |

## Timeline (lab seconds)

| t | Event |
|---|---|
| 15.5 | the malformed `PaymentSucceeded` is published (partition 11, offset 876) |
| 16 | saga worker: `poison record — partition BLOCKED until fixed` (repeated every 5 s, 12 times) |
| 22 | `MessagesPoisoned` condition true (ticket; no `for:`) |
| 20–74 | `checkout_sagas_oldest_age_seconds` grows 1 s per second (48.8 s at t=74); orders AWAITING_PAYMENT 14–33 |
| 75 | on-call: order workers stopped (offsets can only move for a stopped group) |
| 80 | on-call: `kafka-skip order-service.checkout-saga payments.payment-events.v1 11 876 --confirm` → committed 877 |
| 82.8 | order workers started; partition 11 drains |
| 61 (after traffic) | all 241 orders confirmed, all six invariants hold |

## Detection

- **Worked:** `MessagesPoisoned` 6.5 s after the record; the log line named topic, partition, offset, key and the
  contract field. The record-age signal for that topic grew without pause (Part 38.17: an in-flight poison record ages).
- **Would have worked later:** `SagasStuck` (oldest saga > 120 s, `for: 2m`) at about t=4 min.
- **Did not exist:** a signal that says "one partition of a BLOCKING consumer is stopped" separately from "a
  retrying consumer sent something to its DLT". Both are `MessagesPoisoned`; the first holds customers' orders.

## Root cause and trigger

- **Trigger:** a `PaymentSucceeded` without `paymentId` (injected; in production: a producer code path that no test
  covered, a replay of an old record, a hand-written event).
- **Why it blocked:** the saga is order-sensitive, so a poison reply stops its partition instead of being skipped
  (ADR-014). That is the intended trade-off: a skipped `PaymentSucceeded` would leave a charged customer without an
  order. Here the record was garbage (no order `ord_poison` exists), so skipping it was right — a human decision.
- **Why it was visible as poison at all:** Part 38.18's contract guard. Before it, the same record would have failed
  as a TypeError inside the saga, been redelivered forever as "transient", and `MessagesPoisoned` would not have fired.

## What went well

- The blast radius was one partition: 1/12 of orders, by design.
- The log line had everything needed to act (topic, partition, offset, the field) and nothing sensitive.
- The skip was exact: `kafka-skip` refuses unless the group is stopped AND sits exactly on that offset.

## What went badly

- The consumer library logged the full stack trace with every redelivery (12 × ~1.5 KB) — noise next to the one
  useful line.
- Nothing distinguished "a blocked saga partition" (customer impact) from "a DLT write" (none, yet) — same ticket.
- The runbook had no step for a blocking consumer until this incident (added: `poison-messages`).

## Where we got lucky

- The record was garbage. Had it been a real order's reply with a producer bug, skipping it would have needed a
  second step: send a corrected reply, or let the saga's payment timeout and reconciliation (Part 18.3) settle it.
- The workers stopped cleanly; a crash during the skip would only have repeated the block (no harm).

## Action items

| # | Action | Owner | Status |
|---|---|---|---|
| 1 | Runbook `poison-messages`: the blocking-consumer path (stop, skip exactly, start; then the producer) | checkout | ✅ done (Part 39) |
| 2 | `tools/kafka-skip.js` with the two safety checks | platform | ✅ done (Part 39) |
| 3 | A separate alert for poison on the saga's reply topics, routed with the completion SLO's urgency | checkout | open |
| 4 | Lower the consumer library's per-redelivery error log to one line (log the stack once per record) | platform | open |
| 5 | Find which producer path can emit `PaymentSucceeded` without `paymentId` (a strict contract test on every path) | payments | open (lab: injected) |
| 6 | Run this scenario in the next staging GameDay against MSK; record it in `docs/dr/drills.json` | platform | open |
