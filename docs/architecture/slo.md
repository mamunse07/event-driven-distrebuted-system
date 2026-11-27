# ShopFlow — Service Level Objectives (Part 30)

Source of truth: `infrastructure/observability/slos.yaml`. `npm run slo:rules` generates
`slo-rules.yml`; `npm run check:slo` fails CI when they differ, when `promtool` rejects the rules, or when the
alert unit tests (`infrastructure/observability/tests/*.yml`) fail. ADR-026 records the decisions.

## 1. Vocabulary

| Term | ShopFlow meaning | Who owns it |
|---|---|---|
| **SLI** | good events ÷ valid events, measured where the customer is (the edge) or on the journey's outcome | the service team |
| **SLO** | the target for an SLI over a rolling 28-day window, e.g. 99.9 % | the service team + product |
| **SLA** | a contract with consequences (credits) — **ShopFlow has none today**. If one is signed, it is LOOSER than the SLO (e.g. SLA 99.5 % on the same SLI), so we act long before we owe money. | business + legal |
| **Error budget** | (1 − SLO) × valid events in 28 days: the failures we are allowed | the SLO owner spends it |
| **Burn rate** | error ratio ÷ allowed error ratio. 1 = the budget lasts exactly 28 days | — |

## 2. The SLOs

| SLO | Journey | SLI (good) | Objective | Budget at ~200 k checkouts / 28 d |
|---|---|---|---|---|
| `checkout-availability` | place an order | checkout requests at the edge that are not 5xx | 99.9 % | ~200 failed checkouts |
| `checkout-latency` | place an order | checkout requests answered within 1 s at the edge | 99 % | ~2 000 slow checkouts |
| `checkout-completion` | the order gets decided | accepted orders reaching CONFIRMED / customer-reason CANCELLED within 60 s, not cancelled by our own timeouts | 99.5 % | ~1 000 late / system-cancelled orders |
| `catalog-availability` | browse and search | product + search requests not 5xx | 99.9 % | — |

Why these and not more:
- **4xx are good events** (the customer's mistake or a correct refusal: out of stock, 401, 429 under abuse).
  A 429 that hits normal customers is a capacity bug — watched on the RED dashboard, not in the SLI.
- **Completion exists because availability is blind to async failures.** The Part 30 lab killed the payment
  worker: 100 % of checkouts returned 202, the availability SLO stayed silent, the completion SLO paged.
- **Measured at the gateway** (`gateway_request_duration_seconds`, Part 29), not in each service: a service can
  look healthy while the edge times out on it.
- No per-endpoint SLOs, no 99.99 %: a single-region system on one PostgreSQL primary per service cannot honestly
  promise 4 minutes of failure a month (Part 37 revisits with multi-AZ numbers).

Implementation notes:
- `or vector(0)` around the "bad" counter: a counter never incremented has no series, and the SLI would vanish.
- Prometheus 3 normalises `le` at scrape (`"60"` → `"60.0"`): use `le=~"60|60.0"`, never `le="60"`.
- Completion is counted once per order by the saga (`onCompleted` after the committed transition), so a
  redelivered reply does not count twice (integration test "Part 30.1 completion SLI").
- During an async outage the completion SLI counts in-flight orders as bad until they complete — it over-states
  the damage while the incident runs. The final number comes from the orders themselves (postmortem).

## 3. Error budget policy

Applied by `npm run slo:budget` (`tools/error-budget.js`); `--gate` is what the CI/CD pipeline calls (Part 35).

| Budget remaining (28 d) | What happens |
|---|---|
| ≥ 50 % | normal: ship features |
| 25 – 50 % | watch: the owner reviews the top budget consumers this week |
| 0 – 25 % | LOW: feature releases need the SLO owner's approval; postmortem actions get priority |
| ≤ 0 | EXHAUSTED: feature release freeze for that service until the 28-day SLI is back above the objective; only reliability fixes, security fixes and rollbacks ship |

Exceptions: an incident caused by a dependency outside our control (cloud region) is still counted — the
customer does not care — but the freeze can be lifted by the engineering lead with a written reason. The policy
was agreed by product and engineering BEFORE it was needed; that is what makes it work.

## 4. Alerting

Multi-window, multi-burn-rate (Google SRE Workbook ch. 5), generated for every SLO:

| Severity | Burn rate | Long / short window | `for` | Meaning |
|---|---|---|---|---|
| page | 14.4 | 1 h / 5 m | 2 m | 2 % of the budget in an hour |
| page | 6 | 6 h / 30 m | 15 m | 5 % in six hours |
| ticket | 3 | 1 d / 2 h | 1 h | 10 % in a day |
| ticket | 1 | 3 d / 6 h | 3 h | on course to spend it all |

- **Pages are symptoms** (an SLO burning). **Causes are tickets** (`alerts.yml`: OutboxStuck, QueueWithoutConsumers,
  DbPoolWaiting …): they tell the on-call engineer where to look once paged, and get fixed in working hours when
  no SLO burns.
- Every alert has a runbook (`docs/ops/runbooks.md`) and an owner label.
- Low traffic: at night ShopFlow has ~1 checkout/min; a single 5xx in a 5-minute window is a 20 % error ratio.
  The `for` and the long window protect us; if false pages appear, add a minimum-events condition
  (`and sum(rate(…_count[1h])) > 0.1`) rather than loosening the objective.
- Routing: `severity=page` → the on-call phone, `severity=ticket` → the team queue. **Alertmanager is not part
  of this repository yet** — Part 32 deploys it; the labels are the contract.

## 5. RED and USE

`red-use-rules.yml` records the signals dashboards and runbooks use:

| | Signal | Recording rule |
|---|---|---|
| **R**ate | requests / s per service | `service:http_requests:rate5m` |
| **E**rrors | 5xx ratio per service | `service:http_errors:ratio_rate5m` |
| **D**uration | p99 per service | `service:http_duration_seconds:p99_5m` |
| RED for consumers | messages / s, failure ratio, p99 handling time per destination | `destination:messages:rate5m`, `destination:message_errors:ratio_rate5m`, `destination:message_duration_seconds:p99_5m` |
| **U**tilisation | CPU per process | `instance:process_cpu:utilization5m` |
| **S**aturation | event-loop lag p99, DB pool waiting, outbox age, queue ready | `instance:eventloop_lag_p99:seconds`, `service:db_pool_waiting:max`, `outbox:oldest_pending_age:max_seconds`, `queue:messages_ready:sum` |
| **E**rrors (resource) | restarts, DB rollbacks | `instance:process_restarts:increase1h`, `service:db_rollbacks:ratio_rate5m` |

RED describes **work** (services, consumers); USE describes **resources** (processes, pools, queues). SLOs are
built from RED at the edge; USE explains why RED changed.
