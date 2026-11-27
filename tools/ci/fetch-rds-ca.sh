#!/usr/bin/env bash
# Part 37 — the AWS RDS CA bundle for sslmode=verify-full (RDS certificates do not chain to a public root).
#   fetch-rds-ca.sh <out.pem>        download over HTTPS (TLS-verified), then check it
#   fetch-rds-ca.sh --check <file>   only check: PEM, ≥ 1 certificate, every one a CA, none expired;
#                                    with RDS_CA_SUBJECT set (the download does), every subject must contain it
# Not committed to Git: AWS adds CAs to the bundle (rotations), and the pods must get the current one.
set -euo pipefail
URL=${RDS_CA_URL:-https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem}

check() {
  local f=$1 n=0 bad=0 dir
  dir=$(mktemp -d)
  awk -v d="$dir" '/-----BEGIN CERTIFICATE-----/{n++; f=sprintf("%s/%03d.pem", d, n)} f{print > f} /-----END CERTIFICATE-----/{f=""}' "$f"
  for c in "$dir"/*.pem; do
    [ -e "$c" ] || continue
    n=$((n + 1))
    if ! openssl x509 -in "$c" -noout -checkend 0 >/dev/null 2>&1; then echo "  expired or unreadable: $(openssl x509 -in "$c" -noout -subject 2>/dev/null || echo "$c")"; bad=1; fi
    if ! openssl x509 -in "$c" -noout -ext basicConstraints 2>/dev/null | grep -q 'CA:TRUE'; then echo "  not a CA: $(openssl x509 -in "$c" -noout -subject)"; bad=1; fi
    if [ -n "${RDS_CA_SUBJECT:-}" ] && ! openssl x509 -in "$c" -noout -subject | grep -q "$RDS_CA_SUBJECT"; then echo "  unexpected subject: $(openssl x509 -in "$c" -noout -subject)"; bad=1; fi
  done
  rm -rf "$dir"
  if [ "$n" -eq 0 ]; then echo "✗ $f: no certificates"; return 1; fi
  if [ "$bad" -ne 0 ]; then echo "✗ $f: $n certificates, refused"; return 1; fi
  echo "✓ $f: $n CA certificates, none expired"
}

if [ "${1:-}" = "--check" ]; then check "${2:?file}"; exit $?; fi
OUT=${1:?usage: fetch-rds-ca.sh <out.pem> | --check <file>}
if [ -n "${RDS_CA_FILE:-}" ]; then cp "$RDS_CA_FILE" "$OUT"         # offline / dry runs: a given file, same checks
else curl --fail --silent --show-error --proto '=https' --tlsv1.2 -o "$OUT" "$URL"; fi
RDS_CA_SUBJECT=${RDS_CA_SUBJECT:-Amazon RDS} check "$OUT"
