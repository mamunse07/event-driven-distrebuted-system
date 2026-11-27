#!/usr/bin/env bash
# Part 34 — what runs on every change to infrastructure/terraform (and in the pipeline, Part 35), no AWS needed:
#   1. format     tofu fmt -check
#   2. validate   every stack against the provider schema (init -backend=false: no state, no credentials)
#   3. test       every module's tests/*.tftest.hcl with a mock provider (logic + the contract with Kubernetes)
#   4. scan       checkov: misconfigurations; every accepted finding is an inline skip with a reason
# TOFU=terraform works too (Terraform ≥ 1.11; `-exclude` in labs/part-34/moto-lab.sh is OpenTofu-only).
set -euo pipefail
cd "$(dirname "$0")"
TOFU=${TOFU:-tofu}
CHECKOV=${CHECKOV:-checkov}
fail=0

echo "== fmt"
$TOFU fmt -check -recursive && echo "ok"

echo "== validate"
for d in bootstrap environments/* modules/*; do
  [ -f "$d/main.tf" ] || continue
  out=$( (cd "$d" && $TOFU init -backend=false -input=false -no-color >/dev/null && $TOFU validate -no-color) 2>&1 ) \
    && echo "ok   $d" || { echo "FAIL $d"; echo "$out"; fail=1; }
done

echo "== test"
for d in modules/*; do
  [ -d "$d/tests" ] || continue
  out=$( (cd "$d" && $TOFU test -no-color) 2>&1 )
  summary=$(echo "$out" | grep -E "^(Success|Failure)!" || true)
  if echo "$summary" | grep -q '^Success'; then echo "ok   $d: $summary"; else echo "FAIL $d"; echo "$out" | grep -v '^  - ' | tail -30; fail=1; fi
  rm -f "$d/errored_test.tfstate"
done

echo "== scan"
if command -v "$CHECKOV" >/dev/null; then
  $CHECKOV -d . --framework terraform --compact --quiet --skip-download 2>/dev/null | grep -v "^\s*$" | tail -1 || fail=1
else
  echo "checkov not installed — skipped"
fi
find . -name .terraform -type d -prune -exec rm -rf {} +    # ~700 MB of provider binaries per directory
exit $fail
