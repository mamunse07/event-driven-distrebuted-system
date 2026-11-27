#!/usr/bin/env bash
# Part 31 lab support — ONLY for an environment that cannot pull from Docker Hub.
#
# The book's Dockerfile builds FROM node:24-bookworm-slim (official image). The lab machine's egress policy
# blocks registry-1.docker.io, so this script builds a stand-in with the same shape:
#   - a minimal Debian-family root filesystem (debootstrap --variant=minbase, Ubuntu 24.04 "noble",
#     + ca-certificates), docs/man/apt lists removed           ≈ what "-slim" means
#   - Node.js at /usr/local/bin/node, npm at /usr/local/lib/node_modules/npm, user `node` (uid/gid 1000)
#                                                              ≈ the layout of the official node image
# Two tags:
#   shopflow-lab/node:24-slim         the runtime base (what node:24-bookworm-slim is)
#   shopflow-lab/node:24-slim-build   + the lab proxy's CA for `npm ci` / prebuilt downloads. Build stage only:
#                                       the runtime image never contains it (image-lab.js checks).
# Inputs (prepared outside the script): $NODE_PKG = node-linux-x64-24.x npm package dir, $NPM_TGZ = npm tarball.
set -euo pipefail
WORK=${WORK:-/tmp/claude-0/rootfs}
NODE_PKG=${NODE_PKG:-/tmp/claude-0/node24/package}
NPM_TGZ=${NPM_TGZ:-/tmp/claude-0/node24/npm-11.6.2.tgz}
CA=${CA:-/root/.ccr/ca-bundle.crt}
HERE=$(cd "$(dirname "$0")" && pwd)

if [ ! -d "$WORK/noble" ]; then
  debootstrap --variant=minbase --include=ca-certificates noble "$WORK/noble" http://archive.ubuntu.com/ubuntu
fi
rm -rf "$WORK/slim" && cp -a "$WORK/noble" "$WORK/slim"
rm -rf "$WORK/slim"/var/lib/apt/lists/* "$WORK/slim"/var/cache/apt/* "$WORK"/slim/usr/share/{doc,man,info,locale}/* \
       "$WORK/slim"/var/log/* "$WORK/slim"/tmp/*
tar -C "$WORK/slim" -c . | docker import - shopflow-lab/noble:minbase >/dev/null

CTX=$(mktemp -d)
cp -a "$NODE_PKG" "$CTX/node" && cp "$NPM_TGZ" "$CTX/npm.tgz" && cp "$CA" "$CTX/lab-proxy-ca.crt"
cp "$HERE/Dockerfile.node" "$CTX/Dockerfile"
docker build -q --target runtime -t shopflow-lab/node:24-slim "$CTX" >/dev/null
docker build -q --target build -t shopflow-lab/node:24-slim-build "$CTX" >/dev/null
rm -rf "$CTX"
docker image ls shopflow-lab/node --format '{{.Repository}}:{{.Tag}}  {{.Size}}'
