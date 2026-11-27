#!/usr/bin/env bash
# Lab only: the same local-development secrets as compose (Part 31.5), for the lab overlay's secretGenerator.
# The database URLs name `postgres:5432` — in the cluster that is the Service `postgres` (→ the host).
set -euo pipefail
cd "$(dirname "$0")"
../../../docker/dev-secrets.sh >/dev/null
mkdir -p secrets && chmod 700 secrets
cp ../../../docker/secrets/* secrets/
echo "secrets/ ready ($(ls secrets | wc -l) files)"
