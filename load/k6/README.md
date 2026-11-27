# Load tests (k6)

`checkout.js` — a rising arrival rate (50 → 900 checkouts/s) against order-service. It shows where the
knee is and what happens past it. Used in Part 25 (lab D). `summarise.js` turns k6's JSON output into a
per-10-second table.

```bash
# 1. the real order-service + PostgreSQL + a fake product-service, on :3100
PORT=3100 TOKENS_FILE=/tmp/tokens.json node labs/part-25/serve-checkout.js &

# 2. the load (k6 ≥ 0.50: https://grafana.com/docs/k6/latest/set-up/install-k6/)
k6 run --no-usage-report --out json=/tmp/run.json \
  -e BASE_URL=http://127.0.0.1:3100 -e TOKENS_FILE=/tmp/tokens.json load/k6/checkout.js

# 3. the knee, per 10 s
node load/k6/summarise.js /tmp/run.json 10

# the same without load shedding, for comparison
PORT=3101 MAX_IN_FLIGHT=1000000 MAX_EVENT_LOOP_DELAY_MS=1000000 TOKENS_FILE=/tmp/t2.json node labs/part-25/serve-checkout.js &
```

Rules for numbers you can trust:
- **Open model** (`ramping-arrival-rate` / `constant-arrival-rate`), never a fixed number of looping VUs
  for capacity questions: looping VUs wait for slow answers and so send less exactly when the server is
  struggling (coordinated omission).
- The load generator on **another machine** than the system under test. In the book's lab they share
  2 cores, so the absolute numbers are for that box only; the shape (knee, collapse) is what transfers.
- `dropped_iterations` > 0 means k6 ran out of VUs and did not send what was scheduled. Raise `maxVUs`
  (≈ rate × timeout) or read the results as "at most this load".
