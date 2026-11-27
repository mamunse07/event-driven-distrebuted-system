#!/usr/bin/env bash
# Part 35.4–35.5 lab — tools/ci/deploy.sh end to end WITHOUT a cluster: kubectl and cosign are stand-ins
# (labs/part-35/dry-run/) that record every call; Prometheus is a stand-in that answers "canary = stable".
# Shows the ORDER of what deploy.sh does, and the canary's three exits. It does not show that Kubernetes
# accepts the manifests (Part 32's lab did) or that cosign verifies a keyless signature (needs GitHub OIDC).
#
#   labs/part-35/deploy-dry-run.sh <release-before.json> <release.json>       (e.g. from release-lab.sh)
set -euo pipefail
BEFORE=${1:?release that runs now}; RELEASE=${2:?release to deploy}
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
WORK=$(mktemp -d); trap 'kill "$PROM" 2>/dev/null || true; rm -rf "$WORK"' EXIT
git clone -q "$ROOT" "$WORK/repo"; ln -s "$ROOT/node_modules" "$WORK/repo/node_modules"
cd "$WORK/repo"
export PATH="$HERE/dry-run:$PATH" GITHUB_REPOSITORY=example-org/shopflow LIVE="$WORK/live.json" CANARY_INTERVAL=0
deployments() { kustomize build "$1" | node -e 'const Y=require("yaml");console.log(JSON.stringify({items:Y.parseAllDocuments(require("fs").readFileSync(0,"utf8")).map(d=>d.toJS()).filter(d=>d&&d.kind==="Deployment")}))'; }
# Part 37: deploy.sh fetches the RDS CA bundle; offline, a throwaway CA named like one stands in for it
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$WORK/ca.key" -out "$WORK/rds-ca.pem" -subj "/CN=Amazon RDS lab stand-in" 2>/dev/null
export RDS_CA_FILE="$WORK/rds-ca.pem"
node "$HERE/dry-run/prometheus.js" & PROM=$!
sleep 0.5

run() { # $1 title, rest: deploy.sh args
  local title=$1; shift
  export CALLS="$WORK/calls.txt"; : > "$CALLS"; git checkout -q infrastructure
  echo; echo "=== $title"
  set +e; tools/ci/deploy.sh "$@" 2>&1 | grep -vE 'signature ok|^\{"verdict"|^check [2-5]:'; local rc=${PIPESTATUS[0]}; set -e
  echo "exit $rc — calls to the cluster:"
  grep -v '^cosign' "$CALLS" | sed 's/^/    /'
  echo "    (+ $(grep -c '^cosign verify' "$CALLS") × cosign verify, before anything else)"
}

# 1 staging: no canary
node tools/promote.js --release "$BEFORE" --overlay infrastructure/k8s/overlays/staging > /dev/null
deployments infrastructure/k8s/overlays/staging > "$LIVE"
run "1 staging: verify → pin → migrations → roll out → record" staging "$RELEASE"

# production runs the overlay's tags (as before Part 35): every API Deployment's image changes
git checkout -q infrastructure; deployments infrastructure/k8s/overlays/production > "$LIVE"
run "2 production, canary, Prometheus unreachable → inconclusive → canaries removed, nothing rolled out" production "$RELEASE" --canary http://127.0.0.1:9
run "3 production, canary = stable → both canaries pass → full rollout" production "$RELEASE" --canary http://127.0.0.1:19090
