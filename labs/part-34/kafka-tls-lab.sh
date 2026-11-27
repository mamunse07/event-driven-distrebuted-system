#!/usr/bin/env bash
# Part 34 lab — does ShopFlow's Kafka client really speak TLS (as Amazon MSK's 9094 listener requires)?
#   1. a throwaway CA, a broker certificate for localhost/127.0.0.1, and a SECOND, unrelated CA
#   2. the Kafka-protocol test cluster (tools/kafka-test-cluster) with TLS listeners on 9192–9194
#   3. packages/messaging/test/kafka-tls.test.js against it: produce/consume over TLS, plain text refused,
#      a client that does not trust the broker's CA refuses to talk
# Everything is generated in a temporary directory and deleted afterwards.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
KFAKE_BIN=${KFAKE_BIN:-}
WORK=$(mktemp -d)
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

cd "$WORK"
ssl() { openssl "$@" 2>/dev/null; }
ssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.crt -days 1 -subj "/CN=lab kafka CA"
ssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout other.key -out other-ca.crt -days 1 -subj "/CN=some other CA"
ssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout broker.key -out broker.csr -subj "/CN=localhost"
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > ext
ssl x509 -req -in broker.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -out broker.crt -extfile ext

if [ -z "$KFAKE_BIN" ]; then
  (cd "$ROOT/tools/kafka-test-cluster" && go build -o "$WORK/kfake" .)
  KFAKE_BIN="$WORK/kfake"
fi
PORT=9192 TLS_CERT=broker.crt TLS_KEY=broker.key "$KFAKE_BIN" > kfake.log 2>&1 &
PID=$!
until grep -q "listening" kfake.log; do sleep 0.2; done
cat kfake.log

cd "$ROOT"
KAFKA_TLS_BROKERS=127.0.0.1:9192,127.0.0.1:9193,127.0.0.1:9194 KAFKA_TLS_CA_FILE="$WORK/ca.crt" \
KAFKA_TLS_WRONG_CA_FILE="$WORK/other-ca.crt" \
  npx vitest run --root packages/messaging test/kafka-tls.test.js --reporter verbose
