# ShopFlow — disaster recovery runbooks (Part 37)

Objectives and evidence: `docs/dr/catalog.yaml`, `docs/dr/drills.json` (`npm run check:dr`). Decision: ADR-034.
Every runbook has the same six parts, checked by `npm run check:runbooks`: **Trigger**, **Decide**, **Act**, **Verify**,
**Communicate**, **Drilled**. Commands assume the incident commander's shell: `aws` with the break-glass role of
the account named, `kubectl` on the cluster named, the repository checked out at the release that runs.

Roles (docs/ops/incident-response.md): the **incident commander** decides and talks; the **operator** types; a
second engineer **reads every destructive command aloud before it runs**. Nobody does a restore alone.

## dr-az-loss

**Trigger:** an availability zone (or one database instance, one broker) is gone: AWS Health event for
eu-central-1a/b/c, nodes `NotReady` in one zone, RDS event "Multi-AZ failover", MSK broker offline.

**Decide:** nothing to decide for the data tier — failover is automatic (RDS Multi-AZ DB cluster, MSK, Amazon MQ,
ElastiCache). The IC decides only whether to pause deployments (yes, until the zone is back).

**Act:**
1. Freeze deploys: `gh variable set DEPLOY_FREEZE --body "az-loss $(date -u +%FT%TZ)"` (deploy.yml refuses while set).
2. Watch, do not touch: RDS events (`aws rds describe-events --source-type db-cluster --duration 60`), the
   `outbox-stuck`, `consumer-lag`, `db-pool` alerts, the gateway's 5xx rate.
3. Pods in the lost zone are rescheduled by Kubernetes (topology spread, PDBs — Part 32); if a zone stays down
   > 30 min, scale the node group in the two zones left: `tofu apply -var node_min=6` (production stack).

**Verify:** `kubectl get pods -n shopflow -o wide` — every Deployment at its replica count in the remaining zones;
`/health/ready` 200 through the gateway; `checkout-errors` back under the SLO burn rate; writes acknowledged
during the failover are present (sync standby: none lost — Part 27.6).

**Communicate:** status page "degraded" while 5xx > 1 %; internal channel every 30 min; close with a timeline.

**Drilled:** part27-failover (lab). Not yet in staging (`dr-gameday`).

## dr-restore-service-db

**Trigger:** ONE service's data is wrong and its own code cannot fix it: a migration dropped a column's data, a
`DELETE`/`UPDATE` without `WHERE`, a bug that overwrote rows. Not for an outage (that is `dr-az-loss`).

**Decide:** the IC and the service owner choose the recovery point T (the last good moment: from the audit log,
the deploy time, `pg_stat_statements`). Restoring loses everything the service wrote after T; the other services
keep it — that is what step 6 repairs. Restore into a NEW instance, never over the damaged one.

**Act:**
1. Stop the service's writers: `kubectl -n shopflow scale deploy <svc>-api <svc>-worker --replicas=0`.
   (Its consumers stop; messages wait in Kafka/RabbitMQ — nothing is lost on that side.)
2. Point-in-time restore into a new cluster (keeps the damaged one for forensics):
   `aws rds restore-db-cluster-to-point-in-time --source-db-cluster-identifier shopflow-production-core --db-cluster-identifier shopflow-production-core-r1 --restore-to-time <T> --db-cluster-instance-class db.m7g.large --db-subnet-group-name shopflow-production --vpc-security-group-ids <postgres sg>`
   — the core cluster holds three databases: dump ONLY the damaged one from the restored cluster and load it into
   a fresh database on the live cluster (`pg_dump -Fc -d order_db` → `pg_restore -d order_db_r1`), then swap names
   in one transaction-less step: `ALTER DATABASE order_db RENAME TO order_db_damaged; ALTER DATABASE order_db_r1 RENAME TO order_db;`
3. The database URL does not change (same endpoint, same name). If a NEW endpoint is used instead: update the
   secret (`database-url`, the endpoint name — verify-full checks it, Part 37.4) and force the copy into Kubernetes:
   `kubectl -n shopflow annotate externalsecret <svc> force-sync=$(date +%s) --overwrite`.
4. Find what disagrees, without changing anything:
   `node tools/dr/reconcile-orders.js --orders <url> --payments <url> --inventory <url> --kafka <brokers> --since <T>`
5. Read the report with the service owner: LOST (rebuildable from the event log / not), BEHIND (sagas that moved
   on), REPLAYS (outbox rows that will be sent again), KEYS (idempotency keys lost).
6. Roll forward what the event log has: the same command with `--apply` (idempotent; recreated orders get a
   timeline entry RECOVERED and `shipping_address = {"missing": true}`).
7. Start the service: `kubectl -n shopflow scale deploy <svc>-api --replicas=3 <svc>-worker --replicas=2`.
   Its outbox re-sends what was unpublished at T (consumers deduplicate, Part 18); sagas BEHIND are re-driven by
   the timeout sweep (Part 16) — check `sagas-overdue`.

**Verify:** reconcile again → `lost: 0`; `behind` falls to 0 within the saga timeout; checkout works end to end;
the PSP reconciliation (Part 18.3) shows no capture without an order.

**Communicate:** customers of recovered orders without an address (report from step 5) are contacted by support
before shipping; customers whose order could not be rebuilt and who paid are refunded (list from step 5,
`unrecoverable` with `payment: SUCCEEDED`). Write the postmortem within 5 working days.

**Drilled:** part27-pitr (lab, the restore itself), part37-restore-service (lab, steps 4–6).

## dr-region-loss

**Trigger:** eu-central-1 is unusable for ShopFlow for longer than the RTO we can wait out: AWS declares a
regional event affecting EKS/RDS/MSK, or the control plane is unreachable for > 1 h with no ETA.

**Decide:** the IC with the CTO declares a regional disaster — this is a one-way door (writes in eu-west-1 will
not merge back). Waiting is often right: the ADR-034 RTO is 24 h, a regional event is usually shorter.

**Act:**
1. Freeze deploys (as in `dr-az-loss`); announce maintenance on the status page.
2. Infrastructure in eu-west-1 from the same code: `infrastructure/terraform/environments/production` with
   `-var region=eu-west-1 -var 'azs=["eu-west-1a","eu-west-1b","eu-west-1c"]'` and a NEW state key
   (`-backend-config="key=production-dr/terraform.tfstate"`) — network, EKS, data stores, secrets (replicas exist:
   modules/workload-secrets `replica_region`).
3. Restore the databases from the backup account's vault (`environments/backup`, eu-west-1):
   `aws backup list-recovery-points-by-backup-vault --backup-vault-name shopflow-dr --profile backup` → newest
   point per resource → copy it into the new production account vault in eu-west-1 → `aws backup start-restore-job`.
   RPO: the newest copy — up to 24 h.
4. Images: the same digests are in ECR eu-west-1 (replication, modules/registry); deploy the release that ran:
   `gh workflow run deploy.yml -f release=<release-sha7>` against a `production-dr` GitHub environment (variables:
   the new cluster, role and URLs — created during the first GameDay; it does not exist yet).
5. Secrets: `database-url` and `redis-url` name the NEW endpoints (`tofu output`), verify-full needs the names.
6. Kafka starts empty: rebuild the read models (`dr-rebuild-read-model`); outboxes re-send their last 7 days.
7. DNS: the public record `api.shopflow.example` to the new ALB (TTL 60 s, Route 53 is global).

**Verify:** every `docs/dr/catalog.yaml` region claim: data up to the copy's time, services ready, checkout,
payments reconciled with the PSP for the lost window (orders paid after the copy: refund or recreate by hand).

**Communicate:** the status page with the lost window stated plainly; support briefed with the PSP list.

**Drilled:** never. Part of the first staging GameDay (`dr-gameday`).

## dr-kafka-broker-loss

**Trigger:** an MSK broker offline or under-replicated partitions > 0 for > 5 min (CloudWatch
`UnderReplicatedPartitions`), producer errors in the outbox publishers.

**Decide:** nothing for one broker: replication factor 3 and `min.insync.replicas` 2 keep writes and data (ADR-001).
Two brokers lost: writes are REFUSED (`acks=all` cannot reach 2 in-sync replicas) — outboxes keep the events,
nothing is lost, publication waits. The IC decides whether to wait for MSK or to lower `min.insync.replicas` (no:
that trades a durable write for an available one, ADR-034).

**Act:** watch `outbox-stuck` and `consumer-lag`; a send fails after 30 s at most (producer delivery timeout,
Part 37.4) and the outbox sends it again. Do not restart the publishers to "unstick" them.

**Verify:** `UnderReplicatedPartitions` 0; outbox backlog back to normal; consumer lag decreasing.

**Communicate:** internal only, unless checkout errors rise.

**Drilled:** part37-kafka-broker-loss (lab: one broker lost, then a leader election; 0 events lost).

## dr-rebuild-read-model

**Trigger:** a read model (search_db, reporting_db's projections) is wrong or empty: after a region recovery, a
projection bug, a lost Kafka topic.

**Decide:** the read model's owner. A rebuild never touches the source of truth.

**Act:** bump `PROJECTION_VERSION` (search-service, Part 19.3) — the indexer builds a new collection from the
beginning of the retained topic, the API switches when it is caught up. If the topic is empty (new region):
re-publish the current state from the sources (product-service admin job "republish all products" — not built
yet: a gap in docs/dr/catalog.yaml's notes).

**Verify:** document counts and a sample of products against product-service; search answers.

**Communicate:** "search results may be incomplete" banner while rebuilding.

**Drilled:** never (Part 19's lab rebuilt a projection, not recorded as a DR drill).

## dr-gameday

**Trigger:** the calendar — once per quarter in staging (tier-1 drills expire after 90 days, `check:dr`).

**Decide:** the platform team picks one scenario from `docs/dr/catalog.yaml` whose evidence is oldest or `none`.

**Act:** announce it; run the scenario's runbook in staging as written; time every step; fix the runbook where it
was wrong during the drill, not after; record the drill in `docs/dr/drills.json` (environment `staging`, measured
times, the people) in the same PR as the runbook fixes.

**Verify:** `npm run check:dr` shows the scenario as time-proven.

**Communicate:** a short write-up in the engineering channel: what we expected, what happened, what changed.

**Drilled:** this runbook itself has not run yet; the first GameDay is planned for staging (ADR-034).
