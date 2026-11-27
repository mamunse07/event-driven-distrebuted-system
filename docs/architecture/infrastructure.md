# Infrastructure as code (Part 34)

Decisions: ADR-030 (and ADR-007, ADR-023 updates). Code: `infrastructure/terraform/`. Labs: `labs/part-34/`.

## Layout

```
infrastructure/terraform/
  bootstrap/                 state bucket (local state, run once)
  modules/
    network/                 VPC, 3 tiers × 3 AZs, NAT, endpoints, flow logs            (tests: 6)
    eks/                     cluster, node group, EKS add-ons, access entries             (tests: 6)
    data-stores/             RDS ×2, Amazon MQ, MSK, ElastiCache, their SGs and KMS key   (tests: 6)
    dns/                     private zone <env>.shopflow.internal — the names the manifests use
    workload-secrets/        shopflow/<env>/<service> secret containers + reader policy
    workload-identity/       Pod Identity roles for in-cluster add-ons
    registry/                ECR (shared account)
    environment/             the composition: one ShopFlow environment                    (tests: 4, contract)
  environments/
    shared/  staging/  production/     values only (terraform.tfvars), backend key, provider/account
  policies/                  pinned third-party IAM policies (AWS Load Balancer Controller v2.17.1)
  check.sh                   fmt · validate · test · scan — no AWS needed
```

```
infrastructure/terraform/check.sh                              # every change
cd infrastructure/terraform/environments/staging
tofu init -backend-config=backend.hcl
tofu plan -out=plan && tofu apply plan                          # Part 35: plan in the PR, apply the saved plan
```

## Network (production, 10.0.0.0/16)

| Tier | Subnets (a, b, c) | Aggregate | Route | Holds |
|---|---|---|---|---|
| public | 10.0.0.0/22 · 10.0.4.0/22 · 10.0.8.0/22 | 10.0.0.0/20 | internet gateway | ALB, NAT gateways |
| app | 10.0.64.0/20 · 10.0.80.0/20 · 10.0.96.0/20 | 10.0.64.0/18 | NAT gateway of the same AZ | EKS nodes and pods (VPC CNI) |
| data | 10.0.32.0/22 · 10.0.36.0/22 · 10.0.40.0/22 | 10.0.32.0/20 | none (S3 gateway endpoint only) | RDS, MQ, MSK, ElastiCache |

Staging: 10.1.0.0/16, the same layout, one NAT gateway.

## Security layers, outside in

| Layer | Where | Rule |
|---|---|---|
| Route tables | VPC | the data tier has no internet route |
| Security groups | VPC | each store: its port, from the EKS cluster security group only |
| NetworkPolicy | cluster (VPC CNI agent) | per pod: which ShopFlow process may reach which store (ADR-028) |
| TLS | every store | `rds.force_ssl=1`, AMQPS, Kafka TLS (9094), `rediss://` |
| Credentials | Secrets Manager → External Secrets → files | per service; Terraform never sees the values |
| IAM | Pod Identity | only the two add-ons that call AWS; pods cannot reach the node role (IMDS hop limit 1) |

## The contract with Kubernetes (tested: `modules/environment/tests/contract.tftest.hcl`)

| In the manifests (Git) | Terraform | Test |
|---|---|---|
| ExternalName `postgres.production.shopflow.internal` (and rabbitmq, redis, kafka) | Route 53 records → real endpoints | every ExternalName exists in the zone |
| `KAFKA_BROKERS=kafka-1…3.production.shopflow.internal:9094`, `KAFKA_TLS=true` | broker records, MSK TLS listener | overlay value = Terraform's broker list |
| NetworkPolicy CIDRs 10.0.0.0/20 (ALB), 10.0.32.0/20 (stores) | subnet layout | = the VPC's tiers |
| NetworkPolicy ports 5432, 5671, 9094, 6379 | security-group ports | = the stores' ports |
| ExternalSecret keys `shopflow/production/<service>` | secret containers | every key exists |
| ServiceAccounts `kube-system/aws-load-balancer-controller`, `external-secrets/external-secrets` | Pod Identity associations | — (lab: not emulated) |

## What Terraform manages, and what it does not (34.6)

| Thing | Tool | Why |
|---|---|---|
| VPC, EKS, node groups, EKS add-ons (vpc-cni, coredns, kube-proxy, pod identity agent) | Terraform | AWS API objects, versioned with the cluster |
| RDS, MQ, MSK, ElastiCache, KMS, Route 53, ECR, Secrets Manager containers, IAM | Terraform | AWS API objects |
| AWS Load Balancer Controller, External Secrets Operator, metrics-server, Prometheus | Helm charts, pinned, applied by the pipeline (Part 35) | they live in Kubernetes; Terraform creates only their IAM |
| ShopFlow's Deployments, Services, NetworkPolicies, ExternalSecrets | Kustomize (ADR-028) | released many times a day; not infrastructure |
| ALB, its target groups | the controller, from the Ingress | created from Kubernetes objects |
| Secret VALUES, database users, broker users | runbook below | values must not be in Terraform state |
| Tables, indexes | migrations (ADR-024) | the application owns its schema |

## Runbooks

**First environment, in order:** `bootstrap/` (once) → `environments/shared` (ECR) → staging → production.
Then, per environment:
1. Install the add-ons (Helm; IAM already exists): AWS Load Balancer Controller, External Secrets Operator,
   metrics-server.
2. Database users and databases: from a pod in the cluster, with the RDS-managed master secret
   (`postgres_master_secret_arns` output): `CREATE ROLE <svc>_svc LOGIN PASSWORD …`, `CREATE DATABASE <svc>_db
   OWNER <svc>_svc`, `ALTER ROLE <svc>_svc SET statement_timeout = '5s'` (ADR-023). Generate each password once.
3. Write `shopflow/<env>/<service>` (JSON, keys = the file names: `database-url`, `rabbitmq-url`, …) with
   `aws secretsmanager put-secret-value`, from a workstation that never writes them to disk.
4. Change the Amazon MQ admin password in the broker (the initial one is in the Terraform state); create the
   `shopflow` user for the services.
5. Apply the production overlay.

**Rotate the Redis AUTH token:** bump `redis_auth_version` → apply: a new ephemeral token is written into
ElastiCache and the secret in one run; External Secrets refreshes within its interval (1 h), then restart the
Redis clients (`kubectl rollout restart`).

**Kubernetes upgrade (once a year at least, standard support only):** staging first: `kubernetes_version` →
plan (control plane, then the add-on versions EKS recommends for it, then the node group's AMI) → apply →
run the Part 32 labs' checks → a week later production. Never skip a minor version.

**Drift:** a scheduled `tofu plan -refresh-only -detailed-exitcode` per environment (Part 35); exit code 2
opens a ticket. A person decides: adopt the change into code, or apply to revert it.

## Before the first production apply (open gaps)

The database and Redis URLs must name the ENDPOINTS, not the private aliases (`postgres.production.shopflow.internal`):
the certificates name the endpoints, and verify-full checks it (labs/part-37/tls-lab.sh). The aliases stay for people
and tools. Disaster recovery: `docs/dr/catalog.yaml`, `docs/ops/dr-runbooks.md` (Part 37).

| Gap | Why it matters | Plan |
|---|---|---|
| ~~RDS CA bundle in the pods~~ | `sslmode=verify-full` needs it; RDS certificates do not chain to a public root | **closed in Part 37:** `rds-ca` ConfigMap (deploy.sh, `tools/ci/fetch-rds-ca.sh`), mounted at `/etc/shopflow/rds-ca`; `database-url` = the RDS ENDPOINT name + `sslmode=verify-full&sslrootcert=…`; services refuse anything else in production |
| ~~`rediss://…` with the AUTH token~~ | base config has `redis://redis:6379` | **closed in Part 37:** `REDIS_URL_FILE` / `RATE_LIMIT_REDIS_URL_FILE` from the secrets (key `redis-url`, `rate-limit-redis-url`), the ElastiCache primary ENDPOINT name; plain `redis://` refused in production |
| PgBouncer in production | ADR-023 requires it for API processes | a Deployment in the cluster, or RDS Proxy after re-running `pool-lab.js` B |
| MongoDB (product, search, notification) | not managed here | MongoDB Atlas on AWS with PrivateLink, its own provider and stack |
| ACM certificate, WAF on the ALB | HTTPS listener in the overlay needs a certificate | certificate in the stack with the public zone; WAF with Part 44 |
| Provider lock hashes for every platform | the committed lock files carry linux_amd64 hashes only | `tofu providers lock -platform=…` |

## Lab results (no AWS account: mock providers, and moto as an emulator)

- `check.sh`: fmt ok, 12 stacks/modules valid, 22 tests pass, checkov 323 passed / 0 failed / 38 skipped with
  reasons.
- Contract test caught `prod` vs `production` in the overlay's DNS names (fixed).
- First real plan (moto) caught `for_each` keys unknown until apply (broker host names; fixed with the count).
- Apply against moto: 93 of 120 resources; the rest use APIs moto does not emulate (EKS add-on versions,
  access entries, Pod Identity, MSK configurations; MQ and ElastiCache reads).
- The state: Redis token absent (write-only), RDS master password absent (RDS-managed), MQ admin password
  present (no write-only option).
- Locking: a second plan failed at once with the first plan's lock ID; the lock is an object next to the state.
- Drift: a hand-switched VPC attribute is detected and reverted by `plan`; a hand-added `0.0.0.0/0` rule on the
  PostgreSQL security group is reported by `-refresh-only` but never removed by `plan`.
- Refactoring: renaming a resource → destroy + create; with a `moved` block → no destroy.
- The bucket policy (TLS only) refused the emulator's plain-HTTP requests (403) — removed in the lab only.
