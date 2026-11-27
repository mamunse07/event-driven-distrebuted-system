# Postmortem: payment worker outage and product-service 5xx (Part 30 lab)

**Status:** final · **Severity:** SEV2 (A), SEV2 (B) · **Authors:** checkout on-call · **Reviewed by:** platform
**Note:** this incident was INJECTED by `labs/part-30/incident-lab.js` on real ShopFlow processes, with the alert
rules time-compressed ×60. Times are lab seconds; "≈ prod" gives the production-equivalent (×60).

## Summary

At t=40 s the payment worker process was killed. Checkout kept answering 202, so customers saw their orders
accepted, but no payment was processed for 61 s (≈ 61 min in production) and 240 orders stayed "pending". The
completion SLO paged 6 s later (≈ 6 min). After the restart all orders were decided; 7 took longer than 60 s.
At t=150 s product-service answered 500 for 30 s; 126 checkouts failed with 503; the availability SLO paged after 4 s.

## Impact

| | A: payment worker | B: product-service |
|---|---|---|
| Customers saw | order "pending" up to 62 s (≈ 62 min) | "try again" (503) at checkout |
| Orders | 240 delayed, 0 lost, 790 / 790 decided at the end; 7 over the 60 s SLI threshold | 126 checkouts refused (none created, none charged) |
| SLO | completion: 99.288 % over the lab window | availability: 86.135 % over the lab window |
| Budget | completion burned 1.4× over "6 h" | availability EXHAUSTED (the lab's 4 minutes are the whole window) |

Money: no duplicate or missing charge — payments are idempotent per order (Part 18) and the queue kept every
message (Part 9 quorum queue).

## Timeline (lab seconds)

| t | ≈ prod | Event |
|---|---|---|
| 40 | 0:40 | payment worker killed (SIGKILL). Edge: 202, p99 25 ms, nothing visible |
| 40 | | `TargetDown (9468)` pending → firing at 42 (ticket) |
| 43 | | `QueueWithoutConsumers` payment-service.process pending → firing at 45 (ticket) — **new alert from this postmortem's action item 1, verified in the re-run** |
| 44 | | `CheckoutCompletionBudgetBurn1h` pending → **page at 46** |
| 58 | | `CheckoutCompletionBudgetBurn6h` page |
| 45–100 | | payment queue grows +4/s to 232 ready; `RabbitQueueBacklog` (> 1000) never fires |
| 100 | 1:40 | **mitigation:** worker restarted |
| 103–104 | | completion pages resolve; queue drained to 0 within 5 s |
| 150 | 2:30 | product-service answers 500 |
| 152 | | `CheckoutAvailabilityBudgetBurn1h` pending → **page at 154** |
| 155–175 | | order API 5xx ratio 1, availability error ratio 1; completion SLI NaN (no new orders) |
| 180 | 3:00 | product-service healthy (mitigation) |
| 187 / 212 | | 1 h / 6 h availability pages resolve |

## Detection

- **A:** the symptom page came 6 s (≈ 6 min) after the start — inside the 2 %-of-budget-per-hour design. The
  availability SLO stayed silent the whole time: without the completion SLI this incident would have been found
  by customers. The first cause alert, `TargetDown`, is a ticket and says only "cannot scrape :9468".
- **In the first run (before the action items)** the only cause signal was TargetDown; the queue-depth alert's
  absolute threshold of 1000 was never reached (230 waiting). A queue with no consumer was invisible as such.
- **B:** paged after 4 s. **No cause alert exists** for "a dependency is failing / the circuit is open": the
  on-call engineer learns it from the order-service logs (`circuit opened`, Part 25) or from the order API RED.

## Root cause and trigger

- **Trigger A:** a worker process died (in production: OOM kill, a failed deploy, a node drained without a
  replacement).
- **Why it hurt:** a single payment worker instance with no supervisor restarting it; the edge cannot see
  asynchronous work; the queue backlog alert measured length, not the absence of a consumer.
- **Trigger B:** the product price service failed. **Why it hurt:** checkout must price every order from
  product-service (ADR-006, ADR-021: no cached prices, checkout never degrades); the breaker correctly failed fast with 503.

## What went well

- The SLO pages fired for both incidents, at the right severity, and resolved within seconds of the fix.
- No order or message was lost; everything waiting was processed after the restart (outbox + quorum queue).
- 503 instead of timeouts during B: customers got an answer in ~9 ms (p99), not a spinner.

## What went badly

- Nothing pointed at "payment queue has no consumer" until we added it.
- No dependency-level signal for B.
- The completion SLI over-states the damage while the incident runs (every in-flight order counts as bad until
  it is decided): the "28 d" SLI says 99.288 %, the orders say 7 / 790 over 60 s.

## Where we got lucky

- The saga's timeouts are NOT time-compressed: the outage lasted 61 real seconds, far below the 15-minute payment
  timeout (Part 16), so no order was cancelled by us. The production-equivalent outage (≈ 61 min) would have
  passed it: orders placed in the first ~46 minutes would have been cancelled by our own timeout — exactly what
  the completion SLI counts as `cancelled_by_system`.

## Action items

| # | Action | Type | Owner | Due | Status |
|---|---|---|---|---|---|
| 1 | `QueueWithoutConsumers` alert (consumers == 0 and ready > 0, 2 m) + scrape `queue_consumer_count` | detect | platform | 2026-10-20 | **done** (alerts.yml, promtool test, re-run: fired 5 s after the kill) |
| 2 | At least 2 payment worker replicas + restart policy | prevent | checkout | Part 31/32 | **done** (Part 32: `payment-service-worker` replicas 2, PodDisruptionBudget maxUnavailable 1 — `infrastructure/k8s/base/payment-service.yaml`; status corrected by the Part 43 review, F-14) |
| 3 | Dependency RED metric in the resilient HTTP client (`dependency_requests_total{dependency,outcome}`) + circuit-state gauge; ticket alert "circuit open > 1 m" | detect | platform | Part 33 review | open — `createCircuit().onStateChange` exists, the HTTP client path does not expose it yet |
| 4 | Decide what a payment-worker outage longer than the 15-min payment timeout should do (cancel vs keep waiting with a customer notice); document it in the runbook | mitigate | checkout + product | 2026-10-27 | open |
| 5 | Completion SLI dashboard shows "in-flight" separately from "late" | detect | checkout | 2026-10-27 | open |
| 6 | Alertmanager routing for `severity=page|ticket` | detect | platform | Part 32 | **done in the lab** (Part 32.6: `infrastructure/k8s/monitoring/alertmanager.yml`; status corrected by the Part 43 review, F-14). Production receivers: not built — review finding F-01 |
