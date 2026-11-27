#!/bin/bash
# Runs once, on an empty data directory (docker-entrypoint-initdb.d).
# One PostgreSQL server, but each service gets its OWN database, OWN login role,
# and NO access to anyone else's database (Part 1.8).
set -euo pipefail

create_service_database() {
  local role="$1" database="$2" password="$3"
  psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER}" --dbname postgres \
       -v role="${role}" -v database="${database}" -v password="${password}" <<'SQL'
CREATE ROLE :"role" LOGIN PASSWORD :'password';
CREATE DATABASE :"database" OWNER :"role";
REVOKE CONNECT ON DATABASE :"database" FROM PUBLIC;
SQL
  echo "created ${database} owned by ${role}"
}

create_service_database auth_svc      auth_db      "${AUTH_DB_PASSWORD}"
create_service_database user_svc      user_db      "${USER_DB_PASSWORD}"
create_service_database inventory_svc inventory_db "${INVENTORY_DB_PASSWORD}"
create_service_database order_svc     order_db     "${ORDER_DB_PASSWORD}"
create_service_database payment_svc   payment_db   "${PAYMENT_DB_PASSWORD}"
create_service_database reporting_svc reporting_db "${REPORTING_DB_PASSWORD}"
