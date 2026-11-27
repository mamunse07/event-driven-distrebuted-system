#!/usr/bin/env bash
# Part 37 lab — verified TLS to PostgreSQL and Redis, the way production must connect (the Part 34 gaps).
# Root: writes /etc/hosts entries, turns ssl on in the local cluster 16/main (reload), starts a TLS Redis on
# 127.0.0.1:6390. Everything is undone at the end. Certificates: a throwaway lab CA (no real secrets).
#   sudo labs/part-37/tls-lab.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d); chmod 755 "$W"
HOSTS_MARK="# shopflow-tls-lab"
cleanup() {
  sed -i "/$HOSTS_MARK/d" /etc/hosts
  su postgres -c "psql -qX -c 'ALTER SYSTEM RESET ssl_cert_file' -c 'ALTER SYSTEM RESET ssl_key_file' -c 'SELECT pg_reload_conf()'" >/dev/null || true
  redis-cli -p 6390 --tls --cacert "$W/ca.pem" -a lab-only-redis-token --no-auth-warning shutdown nosave >/dev/null 2>&1 || true
  rm -rf "$W"
}
trap cleanup EXIT

# 1. two CAs (ours, and a stranger's), a database certificate and a Redis certificate — named for the ENDPOINTS
cert() {  # name CN SAN CA
  openssl req -newkey rsa:2048 -nodes -keyout "$W/$1.key" -subj "/CN=$2" -out "$W/$1.csr" 2>/dev/null
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$3" > "$W/$1.ext"
  openssl x509 -req -in "$W/$1.csr" -CA "$W/$4.pem" -CAkey "$W/$4.key" -CAcreateserial -days 2 -extfile "$W/$1.ext" -out "$W/$1.pem" 2>/dev/null
}
for ca in ca stranger; do
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout "$W/$ca.key" -out "$W/$ca.pem" -subj "/CN=Lab $ca root" 2>/dev/null
done
cert db shopflow-lab-order.abc123.eu-central-1.rds.amazonaws.com "DNS:shopflow-lab-order.abc123.eu-central-1.rds.amazonaws.com" ca
cert redis master.shopflow-lab.abc123.euc1.cache.amazonaws.com "DNS:master.shopflow-lab.abc123.euc1.cache.amazonaws.com" ca
cat >> /etc/hosts <<HOSTS
127.0.0.1 shopflow-lab-order.abc123.eu-central-1.rds.amazonaws.com $HOSTS_MARK
127.0.0.1 master.shopflow-lab.abc123.euc1.cache.amazonaws.com $HOSTS_MARK
127.0.0.1 postgres.production.shopflow.internal redis.production.shopflow.internal $HOSTS_MARK
HOSTS

# 2. PostgreSQL: our certificate (a reload is enough since PostgreSQL 10; ssl stays as the distribution set it)
install -o postgres -g postgres -m 600 "$W/db.key" "$W/pg.key"; install -o postgres -g postgres -m 644 "$W/db.pem" "$W/pg.pem"
su postgres -c "psql -qX -c \"ALTER SYSTEM SET ssl_cert_file = '$W/pg.pem'\" -c \"ALTER SYSTEM SET ssl_key_file = '$W/pg.key'\" -c 'SELECT pg_reload_conf()'" >/dev/null
sleep 1

# 3. Redis with TLS only, and an AUTH token (like ElastiCache with transit encryption)
redis-server --port 0 --tls-port 6390 --tls-cert-file "$W/redis.pem" --tls-key-file "$W/redis.key" --tls-ca-cert-file "$W/ca.pem" \
  --tls-auth-clients no --requirepass lab-only-redis-token --daemonize yes --save '' --appendonly no >/dev/null
sleep 0.5

# 4. the bundle check the pipeline runs on the real AWS bundle
echo "== tools/ci/fetch-rds-ca.sh --check (what deploy.sh runs on the downloaded AWS bundle)"
cat "$W/ca.pem" "$W/stranger.pem" > "$W/bundle.pem"
"$HERE/../../tools/ci/fetch-rds-ca.sh" --check "$W/bundle.pem" || true
echo "not a bundle" > "$W/junk.pem"; "$HERE/../../tools/ci/fetch-rds-ca.sh" --check "$W/junk.pem" || true

node "$HERE/tls-lab.js" "$W"
