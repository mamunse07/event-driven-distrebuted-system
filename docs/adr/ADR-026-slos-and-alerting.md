# ADR-026: SLOs as code, burn-rate pages, cause alerts as tickets, error budget policy

- **Status:** Accepted — Part 30
- **Deciders:** platform, checkout, catalog, product
- **Supersedes:** the paging part of ADR-025 decision 7 (CheckoutErrorsHigh / CheckoutSlow as pages)
- **Related:** ADR-016 (saga timeouts), ADR-025 (observability), `docs/architecture/slo.md`,
  `docs/ops/incident-response.md`, `labs/part-30/`

## Context

Part 29 gave ShopFlow metrics and 11 alerts. They were thresholds on causes and on raw error ratios
("> 2 % 5xx for 5 min"): no notion of how much failure is acceptable, the same alert for a 30-second blip and
a slow week-long leak, and nothing that saw a checkout accepted with 202 but never decided. The Part 30 lab
showed it: with the payment worker dead, every edge metric was green; the only cause alert that fired was
TargetDown (a ticket), and the queue backlog threshold (1000) was never reached.

## Decision

1. **Four SLOs, 28-day rolling window**, defined in `infrastructure/observability/slos.yaml`: checkout
   availability 99.9 %, checkout latency (1 s) 99 %, checkout completion (decided within 60 s, not by our own
   timeout) 99.5 %, catalog availability 99.9 %. SLIs measured at the gateway or from the saga's outcome.
2. **SLOs are code.** `tools/slo-rules.js` generates recording and alert rules; CI checks the generated file,
   `promtool check rules` and `promtool test rules` (synthetic incidents A–D, the budget arithmetic,
   QueueWithoutConsumers).
3. **Pages only from multi-window, multi-burn-rate SLO alerts** (14.4×/1 h+5 m and 6×/6 h+30 m page;
   3×/1 d+2 h and 1×/3 d+6 h ticket).
4. **Cause alerts are tickets** with runbooks; they are diagnosis, not paging.
5. **Error budget policy** (slo.md §3) is mechanical and agreed in advance; `npm run slo:budget -- --gate` is
   the pipeline's question (Part 35).
6. **RED for work, USE for resources**, as recording rules (`red-use-rules.yml`).
7. **Incident process and blameless postmortems** with owned, dated action items.
8. **No external SLA** now. If one is signed, it is looser than the internal SLO on the same SLI.

## Alternatives considered

- **Threshold alerts per service (Part 29 style):** simple, but tuned per alert, page for blips, miss slow
  burns. Kept only for causes.
- **SLO tooling (Sloth, Pyrra, OpenSLO):** produce the same rules. Our generator is ~70 lines and has no extra
  runtime; switch if the number of SLOs grows past ~15 or teams want a UI.
- **Request-based completion via traces:** the trace backend samples (10 %, ADR-025); an SLI must see every event.
- **99.99 %:** 4 min/month is not achievable on a single region with one primary per database (ADR-023);
  promising it would make every page meaningless.

## Consequences

- One more metric pair in order-service (`checkout_orders_placed_total`, `checkout_completion_seconds{outcome}`);
  the saga reports completion once, after commit.
- The completion SLI over-states the damage while an async outage runs (in-flight orders count as bad until
  decided); the postmortem takes the final count from order data.
- Low-traffic hours can make a single failure look like a high burn; mitigated by `for` and the long window.
- Alertmanager routing is not in the repository yet (Part 32); until then the labels `severity`, `slo`,
  `owner` are the contract.
- The lab (time-compressed ×60) produced one false completion page at start-up in an earlier run — a
  compression artefact (0.5 s of completion lag is 10 % of a "5 m" = 5 s window); the real 5 m window is 300 s.

## Revisit when (Part 41)

- More than ~15 SLOs, or a team wants a UI for them (Sloth, Pyrra — decision's alternatives).
- An external SLA is signed (it must be looser than the internal SLO on the same SLI).
- An SLO's error budget is exhausted 2 windows in a row: the target or the system is wrong.
- More than 2 pages per on-call week on average over a month (alert fatigue).
