# ADR-021: Resilience policy — deadline propagation, retry budget, load shedding, shared library

- **Status:** Accepted — Part 25. Amended by ADR-035 (Part 38: call budgets enforced at the port; breaker window ≥ 3 × call timeout)
- **Deciders:** platform, checkout, payments
- **Related:** Part 7 (timeouts, retry, breaker, bulkhead in order-service), ADR-010 (gateway), ADR-006 (Redis),
  `docs/architecture/resilience.md`, `labs/part-25/`, `load/k6/`

## Context

Part 7 gave order-service a careful client for one dependency: per-attempt timeout, a total deadline,
retries with full jitter, a circuit breaker and a bulkhead. Four things were still missing, and the
Part 25 labs measured what each costs:

1. **Retries multiply.** With the same per-call policy at three hops, a fully-down leaf received **27×**
   its normal load (lab A). The Part 7 rule (one retrying layer) brings it to 3×, which is still 3× at the
   worst moment.
2. **Deadlines did not travel.** Each hop had its own budget. Under overload the leaf kept working on
   requests whose clients had given up: in lab B, 1 141 of 1 280 completed jobs were for nobody, and the
   leaf stayed busy for 3.7 s after the load stopped.
3. **Nothing refused work.** At 2× capacity, goodput fell to 33 req/s of 160 (lab B). On the real
   order-service (lab D, k6), accepted checkouts fell to **zero** above ~500 req/s offered: every request
   timed out.
4. **The breaker reacted slowly.** A chaos experiment (lab C, E1a) showed that the circuit opened only
   **4.7 s** into a product-service outage at 20 checkouts/s: the 10 s statistics window still remembered
   the healthy baseline.

## Decision

1. **One shared package, `@shopflow/resilience`**, extracted from order-service (now used by three
   services): resilient HTTP client, bulkhead, backoff, retry budget, deadline middleware, load shedder,
   generic circuit.
2. **Deadline propagation.**
   - The gateway sends `x-timeout-ms` = route timeout − 100 ms, and overwrites any value a client sent.
   - A service turns the header into `req.deadline` (capped at 10 s; 5 s when absent), refuses an expired
     request with 504, and offers `req.deadlineSignal` for work that can be aborted.
   - The resilient client uses min(own deadline, caller's remaining) and sends each attempt's budget on.
     An already-expired caller deadline fails before the call and never counts against the circuit.
   - **Relative milliseconds, not an absolute time:** no dependency on synchronised clocks; the error
     (one hop's transfer time) is small and covered by the 100 ms margin.
3. **Retry budget** in every resilient client: retries ≤ 10 % of requests per 10 s window + 5/s.
   Per-call `maxAttempts` stays; the budget bounds the total.
4. **Load shedding.**
   - Services: in-flight limit (order-service 64, from Little's law and lab D) and event-loop delay p99
     ≥ 250 ms → 503 + `Retry-After: 1`. `/health/*` is exempt.
   - Gateway: in-flight limit **per upstream** (256 = 200 sockets + 56 waiting) → 503
     `UPSTREAM_OVERLOADED` + `Retry-After: 2`. One slow service cannot take the others' capacity.
5. **Circuit breaker window 3 s** for order-service → product-service (was 10 s). PayFast calls get a
   circuit too (payment-service): an open circuit fails like a timeout (`PspUnavailableError`), so the
   existing retry and reconciliation paths handle it unchanged.
6. **Graceful degradation where the business allows it** (resilience.md §3). New: product pages may be
   served from a cached copy for up to 24 h while MongoDB is down, marked `x-shopflow-degraded` and
   `no-store`; MongoDB connection errors are 503, not 500. Checkout never degrades: no stale prices.
7. **Chaos experiments with written hypotheses** (`tools/chaos-experiment.js`): steady state, hypothesis,
   blast radius, abort guard, automatic rollback. Lab C is the template; staging uses the same structure.

## Options considered

| | Retry budget (chosen) | Only per-call `maxAttempts` | Adaptive concurrency (gradient, AIMD) |
|---|---|---|---|
| Bounds total extra load | ✅ ≈ 1.1× | ❌ up to maxAttempts× | ✅ indirectly |
| Effect when failures are rare | none (lab A: 100 % success either way) | none | none |
| Complexity | ~50 lines, no coordination | none | high; needs tuning and observability first |

| | Static in-flight limit (chosen) | No shedding | Adaptive limit (Netflix concurrency-limits) |
|---|---|---|---|
| Lab D, 900 req/s offered | ~350 accepted/s, p99 ≤ 360 ms | 0 accepted/s | not measured |
| Needs | a load test to size it | — | a stable latency signal, more code |
| Risk | wrong number after a change → too much or too little shedding | collapse | oscillation |

## Consequences

- ✅ Overload turns into fast refusals, not collapse: lab D keeps ~350 checkouts/s accepted at 900/s offered.
- ✅ A down dependency costs ≈ 1.1× extra load from our retries, not 3× or 27×.
- ✅ Work for callers who have given up is skipped (lab B: 0 jobs for nobody with deadlines).
- ✅ Product pages survive a MongoDB outage for recently seen products.
- ❌ **Static limits go stale.** A faster query or a bigger pod changes the right number. Re-run the k6
  test on every capacity-relevant change; alert on the shed rate (Part 29).
- ❌ **Margins cost work.** With deadlines, the leaf finished 147 jobs that a hop had already stopped
  waiting for (lab B, 683 done, 536 delivered): each hop gives up slightly before its caller.
- ❌ **The 3 s window flaps more at low traffic.** Below ~3.3 calls/s it never reaches the 10-call volume
  threshold, so it never opens there; at higher rates a short burst of failures opens it sooner.
- ❌ **After recovery, the circuit keeps failing for up to `resetTimeout` (5 s).** Lab C: 35–94 checkouts
  failed in the recovery phase while the dependency was already healthy.
- ❌ Stale product pages can show an old price or availability for up to 24 h of outage. Checkout reprices;
  the UI shows the degraded marker.
- ❌ More Redis memory: product entries live up to 24 h instead of 6 min (size the cache Redis, Part 21).

## When to revisit

- The shed rate is regularly > 1 % at normal peak: capacity problem (scale), not a shedding problem.
- More than ~3 services need hand-tuned limits: consider adaptive concurrency limits.
- A service mesh arrives (Part 33): timeouts, retries and budgets can move to Envoy (`retry_budget`,
  `x-envoy-expected-rq-timeout-ms`). Keep one owner per policy, never both.
  **Part 33 (ADR-029):** no mesh for now. The lab measured both owners at once: 4.3 requests per call during an
  outage (app retries without budget/breaker × Envoy's 2 retries), vs 0.04 with this policy alone.
- PostgreSQL work after the deadline becomes visible in `pg_stat_activity`: deadline-derived
  `statement_timeout` (Part 27).
