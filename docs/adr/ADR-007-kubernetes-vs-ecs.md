# ADR-007: Orchestration on Kubernetes (Amazon EKS), not ECS

- **Status:** Accepted — Part 32 (planned since the roadmap; decided once the images existed, Part 31). Amended by ADR-030 (node autoscaling, Part 34); amended by ADR-036 (cluster upkeep is measured, Part 40)
- **Deciders:** platform, engineering lead
- **Related:** ADR-023 (database baseline), ADR-027 (container images), ADR-028 (Kubernetes manifests),
  `docs/architecture/kubernetes.md`, Part 34 (infrastructure as code)

## Context

ShopFlow runs nine services as API and worker processes, migration jobs, and needs: rolling and canary
releases, autoscaling of APIs, per-pod health, network segmentation, secrets from a store, and Prometheus
metrics discovered automatically. The platform team is small (two people part-time). Production is on AWS
(eu-central-1, EU customers).

## Options

| | Amazon ECS (Fargate) | Amazon EKS (Kubernetes) |
|---|---|---|
| Operations | AWS runs the control plane and the hosts; nothing to upgrade | AWS runs the control plane; node groups, add-ons and version upgrades every ~14 months are ours |
| Deployment model | task definitions, services, rolling or CodeDeploy blue/green | Deployments, Jobs, CronJobs, StatefulSets, PDBs; canary via Argo Rollouts or plain Deployments |
| Autoscaling | Application Auto Scaling on CPU/memory/SQS | HPA (CPU, memory, custom/external metrics via KEDA), cluster autoscaling via Karpenter |
| Network policy | security groups per task (coarse, AWS-specific) | NetworkPolicy per pod label (VPC CNI network policy agent) |
| Ecosystem | AWS-only | Prometheus service discovery, External Secrets, cert-manager, OpenTelemetry operator — portable |
| Cost | Fargate premium per vCPU; no idle nodes | control plane fee (~73 USD/month) + EC2 nodes (bin-packing, Spot) |
| Lock-in / skills | AWS-specific; smaller talent pool | standard API; most hires know it |

## Decision

**Amazon EKS**, with managed node groups (later Karpenter, Part 34 — **Update (Part 34, ADR-030):** not yet; a
node autoscaler, Karpenter or EKS Auto Mode, when ADR-030's trigger fires), the AWS Load Balancer Controller, the
VPC CNI network policy agent, External Secrets Operator, and Kustomize manifests (ADR-028).

Reasons, in order: the release strategies and the per-pod policies (NetworkPolicy, PDB, probes) the earlier
Parts assume; Prometheus discovery and the SLO tooling (Part 30) work unchanged; the manifests run the same on
a laptop (k3s/kind) as in production — the Part 32 lab proved the checkout path on a single-node k3s.

## Consequences

- A cluster upgrade every year is planned work (Part 34 runbook); add-ons are pinned and upgraded with it.
- The data stores stay OUTSIDE the cluster (RDS, Amazon MQ, MSK, ElastiCache — ADR-023, Part 32.7).
- Two people can run it only if the cluster stays boring: no service mesh until justified (Part 33), no
  operators we do not need, everything in Git.
- If ShopFlow shrank to a handful of services without these needs, ECS Fargate would be the simpler choice;
  the images (ADR-027) and the 12-factor configuration keep that door open.

## Revisit when (Part 41)

- Cluster upkeep (EKS version upgrades, add-ons, node images) takes more than 10 % of the platform team's time over a quarter (ADR-036: count it).
- Production runs fewer than 5 workloads for 6 months, or the platform team falls below 2 people → ECS Fargate (the images and the 12-factor configuration keep that door open).
- The running EKS version is within 2 months of the end of standard support (≈ 14 months after its release) and no upgrade is scheduled.
