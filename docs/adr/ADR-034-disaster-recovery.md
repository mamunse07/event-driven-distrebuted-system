# ADR-034: Disaster recovery — tiered objectives as code, backup-and-restore to a second region, drills as evidence

- **Status:** Accepted — Part 37
- **Deciders:** platform, service owners, CTO (for the region strategy and its cost)
- **Related:** ADR-001 (Kafka/RabbitMQ), ADR-006 (Redis), ADR-018 (idempotency), ADR-023 (database baseline: Multi-AZ,
  PITR), ADR-030 (infrastructure as code), ADR-031 (pipeline), `docs/dr/catalog.yaml`, `docs/dr/drills.json`,
  `docs/ops/dr-runbooks.md`, `labs/part-37/`

## Context

Parts 27 and 34 gave ShopFlow high availability inside one region (Multi-AZ DB cluster with a synchronous
standby, three-AZ MSK and Amazon MQ, ElastiCache with a replica) and point-in-time recovery for 14 days. Nothing
covered: the region, a compromised production account, the time a recovery takes, or what a restore of ONE
service's database does to the others. The Part 34 gaps (TLS to RDS and Redis) also mattered here: a failover
or a restore changes what a client connects to, and an unverified connection cannot tell. A two-person platform
team and an EU e-commerce budget rule out an always-on second region.

## Decision

1. **Objectives are code** (`docs/dr/catalog.yaml`): per store and per scenario (az, corrupt, region) an RPO, an
   RTO, the mechanism, the runbook, the evidence. `npm run check:dr` (CI) refuses a claim its mechanism cannot meet
   (RPO 0 with an asynchronous standby, a region RPO below the backup interval), a database without objectives,
   Terraform values that disagree, and tier-1 evidence older than 90 days (tier 2: 180, tier 3: 365).
2. **Tiers:** tier 1 = money and stock (order, payment, inventory, the brokers); tier 2 = accounts and catalogue;
   tier 3 = rebuildable (search, reporting projections) or caches.
3. **Within the region** (unchanged, ADR-023): Multi-AZ with a synchronous standby for tier 1 (RPO 0), PITR for 14
   days (RPO ~5 min). **Across regions: backup-and-restore**, not pilot light or warm standby:
   - AWS Backup daily, copied to a vault in a separate **backup account** in **eu-west-1**, locked in compliance
     mode (nobody can delete a recovery point for 7 days; copies kept 90 days);
   - ECR images and service secrets replicated to eu-west-1; the infrastructure is the same Terraform with
     another region and state key.
   - Region RPO **24 h**, RTO **24 h** — stated, and accepted by the CTO against the cost of a standby region.
4. **Kafka and RabbitMQ are not backed up.** Their sources are: outboxes keep 7 days of published rows, the
   databases the state. In a new region the topics start empty; read models are rebuilt; sagas re-send commands.
5. **Restoring one service is a distributed operation.** After a restore to T the other services are evidence:
   `tools/dr/reconcile-orders.js` lists orders lost after T, sagas that moved on, outbox rows that will be re-sent,
   and rolls lost orders forward from `OrderCreated` (Kafka, 30 days). Events do not carry the shipping address
   (PII, Part 14): recovered orders are marked `{"missing": true}` and support asks the customer.
6. **Verified TLS everywhere in production** (closing Part 34's gaps): `sslmode=verify-full` with the RDS CA bundle,
   `rediss://` with the AUTH token, both to the **endpoint names** — the certificates name the endpoints, not our
   private aliases. Services refuse anything else when `NODE_ENV=production` (the lab overlay and compose opt out by
   name: `DATABASE_TLS_REQUIRED=false`, `REDIS_TLS_REQUIRED=false`).
7. **Kafka producer delivery timeout 30 s** (librdkafka default: 300 s): a send to a broker that stopped answering
   fails, and the outbox sends it again, instead of the publisher standing still for five minutes.
8. **Runbooks have six parts** (Trigger, Decide, Act, Verify, Communicate, Drilled), checked in CI; destructive
   steps are read aloud by a second engineer. **Drills are evidence:** lab drills (`labs/part-37/dr-drill.sh`)
   prove mechanisms; a quarterly staging GameDay proves times.

## Alternatives considered

| | Chosen | Alternative | Why not now |
|---|---|---|---|
| Second region | backup-and-restore (RPO/RTO 24 h) | pilot light (replica DBs running in eu-west-1), warm standby, active-active | a cross-region read replica per store + MSK Replicator + a second EKS: several times the cost for an RTO a shop can survive; active-active needs multi-writer data (orders, stock) we deliberately avoided |
| Where copies live | another account + vault lock | same account, another region | a compromised production admin (or a destroy) could delete them |
| Event durability | outbox + sources | MSK Replicator to eu-west-1 | events are derived; replicating them does not save the state they came from |
| TLS to RDS | verify-full, endpoint names | verify-ca with our alias | verify-ca accepts ANY instance with an RDS certificate in the region — including another customer's |
| Objectives | a checked catalog | a wiki page | a page cannot fail the build when a drill is 120 days old |

## Consequences

- ✅ Lab drills: a restored order_db missed 15 orders and 3 saga steps; the event log rebuilt all 15 (addresses
  missing), the reconciliation found the 3; without the event log the same restore leaves 15 lost, 12 of them paid.
- ✅ Lab: one Kafka broker lost and a leader election under load — 3 000 of 3 000 events, no duplicates, p99 ~0.3 s.
- ✅ Lab: verify-full refuses our own alias (`ERR_TLS_CERT_ALTNAME_INVALID`) and a stranger's CA.
- ❌ 26 of 33 objectives have never been drilled; none has a time proven outside a laptop. `check:dr` says so.
- ❌ Region recovery has a 24 h RPO: orders paid after the last copy need the PSP's records (refund or recreate).
- ❌ Endpoint names in secrets make a recovery update the secrets (and force the External Secrets refresh); the
  aliases no longer redirect applications.
- ❌ Bringing a removed broker back in the Kafka test cluster left sends stuck in 3 of 4 runs — not explained; the
  lab does not use that step, a GameDay on MSK must.

## Revisit when

- Revenue per hour of downtime makes 24 h unacceptable → pilot light for tier 1 (cross-region replica of the core
  cluster, ~1 h RTO).
- MongoDB moves to Atlas in Terraform → its objectives get evidence.
- A drill misses its RTO → the runbook or the objective changes in the same PR.
