#!/usr/bin/env bash
# Part 31.5 — LOCAL DEVELOPMENT secrets for compose.app.yaml, as files in ./secrets/ (git-ignored).
# Passwords come from ./.env (copied from .env.example: local-only values); keys are random per machine.
# Production never uses this script: the secret store (Part 34: AWS Secrets Manager) mounts the same file names.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { cp .env.example .env; echo "created .env from .env.example (local development values)"; }
set -a; . ./.env; set +a
mkdir -p secrets && chmod 700 secrets          # the directory protects the files from other users on this host
umask 022                                      # files 0644: the container user (uid 1000) must read the bind mount
put() { [ -f "secrets/$1" ] && [ "${3:-}" = keep ] && return 0; printf '%s' "$2" > "secrets/$1"; echo "  secrets/$1"; }
rand() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

for svc in auth inventory order payment reporting; do
  pw_var="$(echo "$svc" | tr a-z A-Z)_DB_PASSWORD"
  put "${svc}_db_url" "postgresql://${svc}_svc:${!pw_var}@postgres:5432/${svc}_db"
done
put rabbitmq_url "amqp://shopflow:${RABBITMQ_PASSWORD}@rabbitmq:5672/shopflow"
# keys: generated ONCE and kept (re-generating would make existing encrypted data unreadable)
put payment_token_key "$(rand 32)" keep
put auth_key_encryption_key "$(rand 32)" keep
put payfast_webhook_secret "$(rand 24)" keep
# placeholder until auth-service issues the real one (compose.app.yaml header: tools/auth-admin.js create-client)
put order_service_client_secret "$(rand 24)" keep
