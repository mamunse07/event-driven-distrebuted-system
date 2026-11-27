#!/usr/bin/env bash
# Part 35.3–35.5 lab — build once, sign, release by digest, promote, roll back: the CI and deploy steps of
# .github/workflows run by hand against a local OCI registry (zot), because this lab has no ECR.
#
#   1  release 1: every service (tools/affected.js --all) built with the repo's Dockerfile, tagged
#      <version>-<sha7>, pushed; digests → tools/release-manifest.js → release-1.json
#   2  sign every image by digest (cosign, a key pair — CI uses keyless OIDC) + an SBOM attestation (syft)
#   3  a moved tag: someone pushes another image under the same tag — the release does not move with it,
#      and the new digest has no signature
#   4  release 2: one commit that changes payment-service only → affected = [payment-service] → one build;
#      release-2.json keeps every other image of release 1
#   5  promote release 2 into staging, then production; `--same` gate; render: images by digest only
#   6  roll back production to release 1: the same promotion, the older manifest
#
# Needs: docker, zot, cosign, syft, kustomize, node, jq; the lab base images (labs/part-31/base-image).
# Works in a throwaway clone of the repository; the repository itself is not changed.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
REG=${REG:-localhost:5000}
WORK=${WORK:-$(mktemp -d)}
BUILD_ARGS=(--build-arg BUILD_IMAGE=shopflow-lab/node:24-slim-build --build-arg RUNTIME_IMAGE=shopflow-lab/node:24-slim)
say() { printf '\n=== %s\n' "$*"; }
cleanup() { [ -n "${ZOT_PID:-}" ] && kill "$ZOT_PID" 2>/dev/null || true; }
trap cleanup EXIT

# ------------------------------------------------------------------------------------------------ registry
mkdir -p "$WORK/zot"
cat > "$WORK/zot/config.json" <<EOF
{ "storage": { "rootDirectory": "$WORK/zot/data" }, "http": { "address": "127.0.0.1", "port": "5000" }, "log": { "level": "error" } }
EOF
zot serve "$WORK/zot/config.json" > "$WORK/zot/zot.log" 2>&1 &
ZOT_PID=$!
until curl -sf "http://$REG/v2/" > /dev/null; do sleep 0.3; done

git clone -q "$ROOT" "$WORK/repo"
cd "$WORK/repo"
ln -s "$ROOT/node_modules" node_modules                    # tools only (yaml); the images run their own npm ci

build() {   # service sha → build record
  local svc=$1 sha=$2 version tag digest
  version=$(node -p "require('./services/$svc/package.json').version")
  tag="$version-${sha::7}"
  docker build -q "${BUILD_ARGS[@]}" --build-arg SERVICE="$svc" --build-arg VERSION="$version" --build-arg GIT_SHA="$sha" \
    -t "$REG/shopflow/$svc:$tag" . > /dev/null
  docker push -q "$REG/shopflow/$svc:$tag" > /dev/null
  digest=$(docker inspect --format '{{index .RepoDigests 0}}' "$REG/shopflow/$svc:$tag" | cut -d@ -f2)
  printf '{"service":"%s","version":"%s","tag":"%s","digest":"%s"}\n' "$svc" "$version" "$tag" "$digest" > "built/$svc.json"
  printf '  %-22s %-16s %s\n' "$svc" "$tag" "$digest"
}

# ------------------------------------------------------------------------------------------------ 1
say "1 release 1: build everything (first release)"
SHA1=$(git rev-parse HEAD)
mkdir -p built
start=$(date +%s)
for svc in $(node tools/affected.js --all | jq -r '.services[]'); do build "$svc" "$SHA1"; done
echo "  built in $(( $(date +%s) - start )) s"
node tools/release-manifest.js --registry "$REG" --sha "$SHA1" --built built > "$WORK/release-1.json"
jq -c '{gitSha: .gitSha[0:7], rebuilt: (.rebuilt | length), services: (.services | length)}' "$WORK/release-1.json"

# ------------------------------------------------------------------------------------------------ 2
say "2 sign by digest + SBOM attestation"
export COSIGN_PASSWORD=""                                      # lab key pair only; CI signs keyless (OIDC)
(cd "$WORK" && cosign generate-key-pair > /dev/null 2>&1)
COSIGN=(--key "$WORK/cosign.key" --allow-insecure-registry --allow-http-registry --tlog-upload=false --yes)
VERIFY=(--key "$WORK/cosign.pub" --allow-insecure-registry --allow-http-registry --insecure-ignore-tlog)
for image in $(jq -r '.services[].image' "$WORK/release-1.json"); do
  cosign sign "${COSIGN[@]}" "$image" > /dev/null 2>&1
done
image=$(jq -r '.services["order-service"].image' "$WORK/release-1.json")
syft -q "$image" -o spdx-json > "$WORK/order-sbom.spdx.json"
cosign attest "${COSIGN[@]}" --type spdxjson --predicate "$WORK/order-sbom.spdx.json" "$image" > /dev/null 2>&1
echo "  signed: $(jq '.services | length' "$WORK/release-1.json") images"
echo "  verify order-service: $(cosign verify "${VERIFY[@]}" "$image" 2>/dev/null | jq -r 'length') signature(s), claims: $(cosign verify "${VERIFY[@]}" "$image" 2>/dev/null | jq -c '.[0].critical.image')"
echo "  SBOM: $(jq '.packages | length' "$WORK/order-sbom.spdx.json") packages; e.g. $(jq -r '[.packages[] | select(.name=="express" or .name=="pg" or .name=="body-parser") | "\(.name) \(.versionInfo)"] | unique | join(", ")' "$WORK/order-sbom.spdx.json")"
echo "  attestation: $(cosign verify-attestation "${VERIFY[@]}" --type spdxjson "$image" 2>/dev/null | jq -r '.payload' | base64 -d | jq -r '.predicateType')"

# ------------------------------------------------------------------------------------------------ 3
say "3 a moved tag"
tag=$(jq -r '.services["order-service"].tag' "$WORK/release-1.json")
docker build -q "${BUILD_ARGS[@]}" --build-arg SERVICE=order-service --build-arg VERSION=tampered --label lab=moved-tag \
  -t "$REG/shopflow/order-service:$tag" . > /dev/null
docker push -q "$REG/shopflow/order-service:$tag" > /dev/null
moved=$(docker inspect --format '{{index .RepoDigests 0}}' "$REG/shopflow/order-service:$tag" | cut -d@ -f2)
echo "  tag $tag now points to   $moved"
echo "  release-1 still names    $(jq -r '.services["order-service"].digest' "$WORK/release-1.json")"
if cosign verify "${VERIFY[@]}" "$REG/shopflow/order-service@$moved" > /dev/null 2>&1; then echo "  moved image: SIGNED?!"; else echo "  moved image: no valid signature → tools/ci/deploy.sh refuses it"; fi
echo "  (ECR with IMMUTABLE tags — Part 34 registry module — refuses the push itself)"

# ------------------------------------------------------------------------------------------------ 4
say "4 release 2: a change to payment-service only"
node -e "const f='services/payment-service/package.json';const p=require('./'+f);p.version='0.35.0';require('fs').writeFileSync(f, JSON.stringify(p,null,2)+'\n')"
echo "// Part 35 lab: a change that only payment-service sees" >> services/payment-service/src/config.js
git -c user.email=lab@shopflow.example -c user.name=lab commit -qam "payment-service 0.35.0"
SHA2=$(git rev-parse HEAD)
affected=$(node tools/affected.js --base "$SHA1" --head "$SHA2")
echo "  affected: $(echo "$affected" | jq -c '{services, packages, all}')"
rm -rf built && mkdir built
for svc in $(echo "$affected" | jq -r '.services[]'); do build "$svc" "$SHA2"; done
node tools/release-manifest.js --registry "$REG" --sha "$SHA2" --built built --previous "$WORK/release-1.json" > "$WORK/release-2.json"
cosign sign "${COSIGN[@]}" "$(jq -r '.services["payment-service"].image' "$WORK/release-2.json")" > /dev/null 2>&1
jq -r '.services | to_entries[] | "  \(.key | .+"                      " | .[0:22]) \(.value.tag | .+"        " | .[0:16]) built from \(.value.builtFrom[0:7])"' "$WORK/release-2.json"

# ------------------------------------------------------------------------------------------------ 5
say "5 promote release 2: staging, then production"
node tools/promote.js --release "$WORK/release-2.json" --overlay infrastructure/k8s/overlays/production --check 2>&1 | sed 's/^/  before: /' || true
node tools/promote.js --release "$WORK/release-2.json" --overlay infrastructure/k8s/overlays/staging | jq -c '{overlay, changes: [.changes[] | .service]}'
node tools/promote.js --same infrastructure/k8s/overlays/staging infrastructure/k8s/overlays/production 2>&1 | sed 's/^/  gate before production: /' || true
node tools/promote.js --release "$WORK/release-2.json" --overlay infrastructure/k8s/overlays/production | jq -c '{overlay, changes: [.changes[] | .service]}'
node tools/promote.js --same infrastructure/k8s/overlays/staging infrastructure/k8s/overlays/production | sed 's/^/  gate: /'
echo "  rendered production images:"
kustomize build infrastructure/k8s/overlays/production | grep -E '^\s+image:' | sort | uniq -c | sed 's/^/    /'
git diff --stat -- infrastructure/k8s/overlays | tail -1 | sed 's/^/  /'

# ------------------------------------------------------------------------------------------------ 6
say "6 roll back production to release 1"
node tools/promote.js --release "$WORK/release-1.json" --overlay infrastructure/k8s/overlays/production | jq -c '.changes[] | {service, version, from: .from[7:19], to: .to[7:19]}'
for image in $(jq -r '.services[].image' "$WORK/release-1.json"); do
  cosign verify "${VERIFY[@]}" "$image" > /dev/null 2>&1 || { echo "  unsigned: $image"; exit 1; }
done
echo "  release 1 images still in the registry and still signed: rollback needs no rebuild"
echo "  registry: $(curl -s "http://$REG/v2/_catalog" | jq -c '.repositories | length') repositories; payment-service tags: $(curl -s "http://$REG/v2/shopflow/payment-service/tags/list" | jq -c '[.tags[] | select(startswith("sha256-") | not)]')"
say "done — work directory: $WORK"
