# ADR-028: Kubernetes manifests — Kustomize, probes, PDBs, HPA, default-deny, migrations as Jobs

- **Status:** Accepted — Part 32
- **Deciders:** platform, all service teams
- **Related:** ADR-007 (EKS), ADR-021 (resilience: liveness vs readiness), ADR-024 (migrations),
  ADR-026 (SLOs, alert routing), ADR-027 (images), `docs/architecture/kubernetes.md`, `labs/part-32/`

## Context

(Added in Part 41: this ADR was written without one.) ADR-007 chose EKS. Part 32 had to decide HOW ShopFlow's
workloads are described on it: manifests or charts, how probes and shutdown meet the application's health model
(Part 31), how much isolation a namespace gets, how migrations run, and how a release changes pods. The constraints
were a two-person platform team, everything reviewable in Git, and the same manifests on a laptop (k3s) and in
production.

## Decision

1. **Kustomize** (built into kubectl): `infrastructure/k8s/base` + overlays (`lab`, `production`). No Helm
   charts for our own services: plain YAML is reviewable, overlays carry only differences. Third-party
   add-ons may come as Helm charts (Part 34).
2. **One namespace `shopflow`** with Pod Security `restricted` enforced; every pod non-root, read-only root
   filesystem, no capabilities, `seccompProfile: RuntimeDefault`, no ServiceAccount token unless it calls the API.
3. **Probes:** `startupProbe` and `livenessProbe` on `/health/live` (the process only), `readinessProbe` on
   `/health/ready` (database, schema, not shutting down). Never a dependency in liveness.
4. **Shutdown:** `terminationGracePeriodSeconds: 30` > `SHUTDOWN_TIMEOUT_MS` (25 s); the app keeps serving
   for `SHUTDOWN_DRAIN_MS` (5 s) after SIGTERM while endpoints are removed (no `preStop` needed).
5. **Resources:** CPU and memory requests on every container, memory limits, **no CPU limits** (throttling,
   Part 31.4). Requests come from measurements and are reviewed with VPA recommendations (Part 34).
6. **Availability:** APIs ≥ 2 replicas (production 3, one per zone, topology spread), `maxSurge 1 /
   maxUnavailable 0`, a PodDisruptionBudget (`maxUnavailable: 1`) per Deployment, HPA on CPU (70 % of the request).
7. **Migrations are Jobs**, deleted and re-applied by the pipeline each release; the app's `assertMigrated`
   keeps new pods un-ready until the Job finished (Part 28).
8. **Configuration:** one ConfigMap for shared settings, one Secret per service mounted as files
   (`NAME_FILE`, ADR-027). Secrets come from the External Secrets Operator in production, never from Git.
9. **Network:** default-deny in the namespace, then named flows (ingress → gateway → APIs, DNS, data stores,
   metrics scrape from `monitoring`).
10. **Data stores outside the cluster**, behind Services without selectors (lab) or `ExternalName` (production).
11. **Release strategies:** rolling update by default; canary as a second Deployment with the same Service
    labels when a change is risky; blue/green (Service selector switch) for changes that must flip at once.
    Automated canary analysis (Argo Rollouts) only after the manual process is routine.
12. **Monitoring:** Prometheus discovers pods through a namespaced Role (pods: get/list/watch); Alertmanager
    routes `severity=page` to the pager and everything else to the ticket queue (closing ADR-026).

## Alternatives considered

- **Helm for our services:** templates hide the YAML being applied; values files grow into a second
  configuration language. Kustomize overlays are enough for two environments.
- **CPU limits everywhere:** predictable billing per pod, but throttling raised p99 six-fold at 60 % of the
  quota (Part 31 lab). Memory limits stay (a leak must not take the node).
- **`preStop: sleep 5`:** equivalent to the in-process drain; we keep one mechanism, in the app, tested.
- **Migrations in an initContainer:** runs once per POD (N replicas race, Part 28). A Job runs once per release.
- **Data stores as StatefulSets:** possible (the lab runs its rate-limit Redis that way) but backups, upgrades,
  failover and storage are then ours; ADR-023 keeps them managed.

## Consequences

- Requests are a capacity contract: in the lab, requests (not usage) blocked a rollout's surge pod and an HPA
  scale-up ("Insufficient cpu"); production needs node autoscaling (Karpenter, Part 34) and headroom.
- A changed Secret rolls the pods that mount it (hash suffix); a changed ConfigMap does not — environment
  variables are read at start. Shared ConfigMap changes need an explicit `kubectl rollout restart`.
- Keep-alive connections survive readiness changes: callers must handle 503 from an un-ready pod
  (ShopFlow's 503s carry Retry-After since Part 32).

## Revisit when (Part 41)

- More than 3 overlays, or more than 20 patches in one overlay (a generator or Helm for our own services).
- Canary releases more than once a week (Argo Rollouts, decision 11).
- A second cluster (a second region, ADR-034) — GitOps (ADR-031's trigger).
