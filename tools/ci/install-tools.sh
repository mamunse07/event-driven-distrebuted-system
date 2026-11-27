#!/usr/bin/env bash
# Part 35 — the CLI tools the pipeline needs, pinned by version AND sha256 (a release asset can be replaced;
# a checksum written here cannot). Installs into $1 (default: ./.tools/bin).
#   promtool 3.7.3 (check:slo) · kustomize 5.7.1 (render overlays) · actionlint 1.7.8 (lint the workflows)
set -euo pipefail
DEST=${1:-.tools/bin}
mkdir -p "$DEST"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fetch() {   # url sha256 file
  curl -fsSL --retry 3 -o "$TMP/$3" "$1"
  echo "$2  $TMP/$3" | sha256sum -c --quiet -
}

fetch https://github.com/prometheus/prometheus/releases/download/v3.7.3/prometheus-3.7.3.linux-amd64.tar.gz \
  fc9e5da126817438cf2820d9a7206c75e3122802ba8d20add3a6219a59ca6913 prometheus.tgz
tar -xzf "$TMP/prometheus.tgz" -C "$TMP" prometheus-3.7.3.linux-amd64/promtool
mv "$TMP/prometheus-3.7.3.linux-amd64/promtool" "$DEST/"

fetch https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize%2Fv5.7.1/kustomize_v5.7.1_linux_amd64.tar.gz \
  ea375e7372f9aa029129d4b2d16c66b7750b7f1213c4f66f910d981c895818d8 kustomize.tgz
tar -xzf "$TMP/kustomize.tgz" -C "$DEST" kustomize

fetch https://github.com/rhysd/actionlint/releases/download/v1.7.8/actionlint_1.7.8_linux_amd64.tar.gz \
  be92c2652ab7b6d08425428797ceabeb16e31a781c07bc388456b4e592f3e36a actionlint.tgz
tar -xzf "$TMP/actionlint.tgz" -C "$DEST" actionlint

"$DEST/promtool" --version | head -1
"$DEST/kustomize" version
"$DEST/actionlint" --version | head -1
