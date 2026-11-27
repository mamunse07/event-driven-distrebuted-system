#!/usr/bin/env bash
# Part 35.4 — smoke test of one environment through its public entry point (the ALB → api-gateway):
# the gateway answers ready, and a protected route is protected. Anything deeper is the SLO alerts' job.
set -euo pipefail
BASE=${1:?base url, e.g. https://staging.shop.example}
expect() {   # path expected-status
  local got
  got=$(curl -s -o /dev/null -w '%{http_code}' --retry 5 --retry-all-errors --max-time 5 "$BASE$1")
  if [ "$got" = "$2" ]; then echo "ok   $1 -> $got"; else echo "FAIL $1 -> $got (expected $2)"; return 1; fi
}
expect /health/ready 200
expect /api/v1/orders 401        # routed to order-service's route table, refused without a token at the edge
