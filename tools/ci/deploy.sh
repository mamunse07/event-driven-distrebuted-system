#!/usr/bin/env bash
# Part 35.4–35.5 — deploy ONE release to ONE environment (the deploy workflow calls it; so can a person).
#
#   tools/ci/deploy.sh <staging|production> <release.json> [--canary <prometheus-url>]
#
#   1. verify   every image of the release is signed by THIS repository's CI on main (cosign, keyless)
#   2. pin      tools/promote.js: the overlay's images → the release's digests
#   3. migrate  delete finished migration Jobs, apply them, wait (new pods stay un-ready until done, Part 28)
#   4. canary   (--canary) for each API Deployment whose image changes: a 1-replica `-canary` beside the stable
#               pods, analysed by tools/canary-analysis.js; fail → canary deleted, nothing else changed, exit 1
#   5. roll out apply the whole overlay; `rollout status` for every Deployment; delete the canaries
#   6. record   annotate the namespace with the release (what runs here — the rollback target of the next one)
#
# Needs: kubectl (context = the environment's cluster), kustomize, cosign, node, jq.
# Rollback = this script with the PREVIOUS release.json: the same path, the same checks, no special case.
set -euo pipefail
ENVIRONMENT=${1:?environment}; RELEASE=${2:?release.json}; shift 2
CANARY_PROM=""
if [ "${1:-}" = "--canary" ]; then CANARY_PROM=${2:?prometheus url}; fi
NS=shopflow
OVERLAY="infrastructure/k8s/overlays/$ENVIRONMENT"
REPO=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY (owner/name) is needed to verify signatures}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
log() { printf '[deploy %s] %s\n' "$ENVIRONMENT" "$*"; }

release_id=$(jq -r .gitSha "$RELEASE")
log "release $release_id → $ENVIRONMENT"

# 1. verify: signed by ci.yml on main of this repository, nothing else
jq -r '.services[].image' "$RELEASE" | while read -r image; do
  cosign verify "$image" \
    --certificate-identity "https://github.com/$REPO/.github/workflows/ci.yml@refs/heads/main" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com > /dev/null
  log "signature ok: $image"
done

# 2. pin the overlay to the release and render it
node tools/promote.js --release "$RELEASE" --overlay "$OVERLAY" > "$WORK/promote.json"
node tools/promote.js --release "$RELEASE" --overlay "$OVERLAY" --check
kustomize build "$OVERLAY" > "$WORK/rendered.yaml"

# 2b. Part 37: the RDS CA bundle (verify-full) — fetched and checked, never from Git; before anything that mounts it
tools/ci/fetch-rds-ca.sh "$WORK/global-bundle.pem"
kubectl -n "$NS" create configmap rds-ca --from-file=global-bundle.pem="$WORK/global-bundle.pem" --dry-run=client -o yaml | kubectl apply -f -

# 3. migrations first: finished Jobs are immutable (Part 32), so delete, apply, wait
kubectl -n "$NS" delete job -l app.kubernetes.io/component=migration --ignore-not-found
jobs_of() { node -e '
  const YAML = require("yaml"); const fs = require("fs");
  const docs = YAML.parseAllDocuments(fs.readFileSync(process.argv[1], "utf8")).map((d) => d.toJS()).filter(Boolean);
  process.stdout.write(docs.filter((d) => d.kind === "Job").map((d) => YAML.stringify(d)).join("---\n"));' "$1"; }
jobs_of "$WORK/rendered.yaml" > "$WORK/jobs.yaml"
if [ -s "$WORK/jobs.yaml" ]; then
  kubectl apply -f "$WORK/jobs.yaml"
  kubectl -n "$NS" wait --for=condition=complete job -l app.kubernetes.io/component=migration --timeout=600s
  log "migrations complete"
fi

# 4. canary
canaries=()
if [ -n "$CANARY_PROM" ]; then
  kubectl -n "$NS" get deploy -o json > "$WORK/live.json"
  mapfile -t canaries < <(node tools/canary.js candidates --manifests "$WORK/rendered.yaml" --live "$WORK/live.json")
  for d in "${canaries[@]}"; do
    node tools/canary.js render --manifests "$WORK/rendered.yaml" --deployment "$d" | kubectl apply -f -
    kubectl -n "$NS" rollout status "deploy/$d-canary" --timeout=300s
    log "canary $d-canary is ready"
  done
  for d in "${canaries[@]}"; do
    service=$(kubectl -n "$NS" get deploy "$d" -o jsonpath='{.spec.template.metadata.labels.app\.kubernetes\.io/name}')
    # 5 checks one minute apart, each over the last 5 minutes: the first fail aborts
    if ! node tools/canary-analysis.js --prometheus "$CANARY_PROM" --service "$service" --window 5m --checks 5 --interval "${CANARY_INTERVAL:-60}"; then
      log "canary $d FAILED or inconclusive — removing all canaries; stable pods untouched"
      for c in "${canaries[@]}"; do kubectl -n "$NS" delete deploy "$c-canary" --ignore-not-found; done
      exit 1
    fi
    log "canary $d passed"
  done
fi

# 5. roll out everything (the canaries go first: their capacity is needed for the surge pods — Part 32 lab)
for d in "${canaries[@]}"; do kubectl -n "$NS" delete deploy "$d-canary" --ignore-not-found; done
kubectl apply -f "$WORK/rendered.yaml"
for d in $(kubectl -n "$NS" get deploy -l app.kubernetes.io/part-of=shopflow -o name); do
  kubectl -n "$NS" rollout status "$d" --timeout=600s
done

# 6. record what runs here
kubectl annotate namespace "$NS" --overwrite "shopflow.io/release=$release_id" "shopflow.io/deployed-at=$(date -u +%FT%TZ)"
log "done: $(jq -c '.changes | map(.service)' "$WORK/promote.json")"
