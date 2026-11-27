#!/usr/bin/env bash
# Part 31 lab support — THIS lab machine only (no Docker Hub, so no postgres/rabbitmq/kafka images):
# the ShopFlow CONTAINERS talk to the data stores running on the host, through the docker0 address.
# compose-lab.js maps the compose service names (postgres, rabbitmq, kafka, redis, …) to that address.
# On your machine you do not need this: `docker compose -f compose.yaml -f compose.app.yaml up` runs everything.
set -euo pipefail
DOCKER0=${DOCKER0:-172.17.0.1}
PGHBA=$(su postgres -s /bin/bash -c "psql -tAc 'SHOW hba_file'")
CUR=$(su postgres -s /bin/bash -c "psql -tAc 'SHOW listen_addresses'")
case ",$CUR," in *",$DOCKER0,"*) ;; *) su postgres -s /bin/bash -c "psql -qc \"ALTER SYSTEM SET listen_addresses = '$CUR,$DOCKER0'\"";; esac
grep -q "172.16.0.0/12" "$PGHBA" || echo "host all all 172.16.0.0/12 scram-sha-256   # Part 31 lab: containers" >> "$PGHBA"
pg_ctlcluster 16 main restart
# Kafka-protocol test cluster on docker0 (kfake advertises the address it listens on)
pgrep -f kfake-docker >/dev/null || (cd /tmp/claude-0/kfake-docker && KFAKE_HOST=$DOCKER0 setsid nohup ./kfake-docker > kfake.log 2>&1 < /dev/null &)
# Redis for the containers (the host's own Redis stays on 127.0.0.1)
redis-cli -h "$DOCKER0" ping >/dev/null 2>&1 || redis-server --bind "$DOCKER0" --port 6379 --protected-mode no --save '' --daemonize yes >/dev/null
echo "host infrastructure reachable on $DOCKER0"
