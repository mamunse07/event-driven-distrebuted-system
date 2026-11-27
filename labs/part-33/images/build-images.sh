#!/usr/bin/env bash
# Part 33 lab images (local only — Docker Hub, ghcr.io, gcr.io and cr.l5d.io are not reachable from the lab):
#   shopflow-lab/envoy:1.36.2      official Envoy release binary on the lab base (Dockerfile.envoy)
#   shopflow-lab/mesh-app:0.33.0   lab app containers (Dockerfile.mesh-app)
# ENVOY_BIN: the downloaded release binary (envoy-1.36.2-linux-x86_64), checked against checksums.txt.asc.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
ENVOY_BIN=${ENVOY_BIN:-/tmp/claude-0/envoy/envoy}

CTX=$(mktemp -d)
trap 'rm -rf "$CTX"' EXIT
cp "$ENVOY_BIN" "$CTX/envoy"
docker build -q --network host -f "$HERE/Dockerfile.envoy" -t shopflow-lab/envoy:1.36.2 "$CTX"

rm -rf "$CTX"/*
mkdir -p "$CTX/node_modules/@shopflow/resilience"
cp -r "$ROOT/labs/part-33/app" "$CTX/app"
cp -r "$ROOT/packages/resilience/package.json" "$ROOT/packages/resilience/src" "$CTX/node_modules/@shopflow/resilience/"
cp -r "$ROOT/node_modules/opossum" "$ROOT/node_modules/undici" "$CTX/node_modules/"
docker build -q --network host -f "$HERE/Dockerfile.mesh-app" -t shopflow-lab/mesh-app:0.33.0 "$CTX"
