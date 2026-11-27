# ShopFlow on Kubernetes (Part 32)

ADR-007 (EKS) and ADR-028 (manifests) record the decisions. Labs: `labs/part-32/`.

## Layout

```
infrastructure/k8s/
  base/                  namespace (PSA restricted), shared ConfigMap, data-store Services, NetworkPolicies,
                         api-gateway, order-service (Job + API + worker), inventory-service, payment-service
  overlays/lab/          single-node k3s: local images, data stores on the host (EndpointSlices), Redis StatefulSet,
                         secrets from ./secrets (git-ignored, make-secrets.sh)
  overlays/production/   EKS: ECR images, ExternalName data stores, ALB Ingress, VPC network policies, 3 replicas;
                         Part 34: ExternalSecrets (AWS Secrets Manager), MSK over TLS — names and CIDRs are a
                         tested contract with infrastructure/terraform (docs/architecture/infrastructure.md)
  monitoring/            Prometheus (pod discovery, namespaced Role) + Alertmanager (page vs ticket routing)
```

```
kubectl kustomize infrastructure/k8s/overlays/lab | kubectl apply -f -      # lab
kubectl kustomize infrastructure/k8s/overlays/production > release.yaml      # pipeline (Part 35)
```

## Per process

| Object | api-gateway | order API | order worker | inventory / payment worker |
|---|---|---|---|---|
| Replicas (lab / prod) | 2 / 3, HPA 2–6 | 2 / 3, HPA 2–8 | 1 / 2 | 1 / 2 |
| CPU request · memory request/limit | 250m · 256/512 Mi | 250m · 256/512 Mi | 100m · 192/384 Mi | 100m · 192/384 Mi |
| startup / liveness | `/health/live` | `/health/live` | `:3100/health/live` | `:3104` / `:3106` |
| readiness | `/health/ready` | `/health/ready` (DB, schema) | `:3100/health/ready` | idem |
| PDB | maxUnavailable 1 | maxUnavailable 1 | maxUnavailable 1 | maxUnavailable 1 |
| Secret (files under `/run/secrets/shopflow`) | — | `order-service` | `order-service` | `inventory-service` / `payment-service` |
| Talks to | APIs, auth, redis-ratelimit | postgres, rabbitmq, redis, product, auth | postgres, rabbitmq, kafka | postgres, rabbitmq, kafka |

Migrations: Jobs `order-migrate`, `inventory-migrate`, `payment-migrate` (delete + apply each release).

## Release procedure (until Part 35 automates it)

1. `kubectl delete job -l app.kubernetes.io/component=migration -n shopflow` (finished Jobs are immutable).
2. Apply the overlay with the new tags. Migrations run; new pods stay un-ready until they finish.
3. `kubectl rollout status` per Deployment; watch the SLO burn alerts (Part 30).
4. Problem: `kubectl rollout undo deploy/<name>` (the previous ReplicaSet; 5 kept). The schema stays
   (forward-only migrations, expand-and-contract — Part 28).
5. Risky change: canary first (Part 35: automated — `tools/ci/deploy.sh --canary`, ADR-031) — a second Deployment `<name>-canary`, 1 replica, same Service labels; compare its
   error rate and latency (`track="canary"`) with the stable pods for at least one SLO window; promote or delete.

## Things the lab showed

- Requests, not usage, decide scheduling: a surge pod and an HPA scale-up stayed Pending ("Insufficient cpu").
- The HPA sees CPU **of the request**: at 98 % node CPU the APIs stayed below 70 % of their request — the
  bottleneck (the synchronous price lookup timing out at 300 ms and opening the breaker, the saga workers, the
  shared node) was invisible to it, and more API pods would not have removed it.
- Readiness removes a pod from the Service, but existing keep-alive connections still reach it: the gateway
  got the order API's answers (now 503 + Retry-After) during a database outage.
- Liveness on `/health/ready` restarted healthy processes during a database outage and slowed recovery.
- `maxUnavailable: 1` with one replica protects nothing.
- Kubelet image garbage collection deletes unused images when the disk looks full — including base images a
  build needs (lab note in `labs/part-32`).
- Part 35: the stable pods carry `track: stable` (pod template label). Before, only the canary had a `track`
  label, so Prometheus could not compare the two tracks (erratum to 32.8). Feature flags arrive as the
  ConfigMap `feature-flags` (no hash suffix, mounted as a directory: updated in place, ADR-032).
