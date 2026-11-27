# Service mesh (Part 33)

Decision: **no mesh for now** — ADR-029 (triggers, first candidate: Istio ambient). Lab: `labs/part-33/`.

## What a mesh would take over, and who owns it today

| Concern | Owner today | With a mesh | Rule |
|---|---|---|---|
| Network reachability | NetworkPolicy (ADR-028) | NetworkPolicy + mesh authorization | keep NetworkPolicy either way (defence in depth; a mesh does not see non-mesh traffic) |
| Caller identity | service token on `/internal/*` (ADR-019) | mTLS peer identity (SPIFFE ID of the ServiceAccount) | the app still authorizes business actions (scopes); the mesh authorizes service-to-service |
| Encryption pod ↔ pod | none (private VPC) | mTLS, certificates rotated by the mesh | STRICT only after PERMISSIVE showed no plain-text callers |
| Timeouts, retries, budget, breaker | `@shopflow/resilience` | Envoy route/cluster config | **one owner per policy** (ADR-021); never retries in both |
| Per-pod outlier ejection | — (readiness + alerts) | Envoy outlier detection | the one feature our client cannot copy (it sees a Service, not pods) |
| Traffic split | pod-count canary (ADR-028) | weighted routes | needs the mesh or a weight-aware ingress |
| L7 metrics, traces | in the app (ADR-025) | also from the proxies | proxies add hop metrics; they cannot add business context |

## The lab: a mesh data plane by hand

```
labs/part-33/
  envoy-config.js     the "control plane": caller sidecar (6 outbound listeners, one per policy) and server sidecar
                      (mTLS :8443, RBAC on the peer's SPIFFE ID, x-forwarded-client-cert, app on 127.0.0.1:8080)
  manifests.js        namespace mesh-lab (PSA restricted), native sidecars (initContainer, restartPolicy: Always)
  mesh-lab.js         setup · overhead · identity · retries · outlier · split
  app/                product-fake.js (switchable faults), drive.js (order-service's resilient client, open loop),
                      tls-probe.js
  images/             build-images.sh: Envoy 1.36.2 release binary on the lab base, lab app image
```

```
labs/part-33/images/build-images.sh
node labs/part-33/mesh-lab.js                 # all steps (≈ 6 min); or name the steps
kubectl delete namespace mesh-lab             # afterwards
```

The lab CA and the workload certificates are created in a temporary directory, stored only as Kubernetes
Secrets (24 h validity) and deleted locally.

## Results (k3s, one node, 2 vCPU, Envoy 1.36.2 — compare rows, not absolute values)

| Experiment | Without mesh feature | With it |
|---|---|---|
| Latency, 200 req/s (p50 / p99) | 1.1–1.2 / 7.5–8.6 ms | 2.6–2.9 / 30–40 ms (two sidecars, mTLS, HTTP/2) |
| CPU per request (all containers on the path) | 1.7–1.8 ms | 3.1–3.4 ms |
| Proxy memory (resident) | — | ~15–16 MiB each (static config; a mesh-wide config is larger) |
| Outage, retries reaching product per call | 0.04 (app budget + breaker) | 4.3 (app retries without budget/breaker × Envoy 2 retries) |
| 30 % errors, successful calls | 84 % (app, 10 % budget) | 97.6 % (Envoy retries) · 100 % (both, 1.39 requests per call) |
| One of two pods broken | 57.5 % ok (breaker never opened) | 100 % (outlier ejection, or retry on another pod) |
| Broken canary | 666 / 2 000 failed (1 of 3 pods = 33 %) | 93 / 2 000 failed (weight 5 %) |
| Wrong identity / no certificate | (service token check in the app) | 403 `RBAC: access denied` / TLS alert "certificate required" |

## If a trigger fires (ADR-029)

1. Istio ambient, PERMISSIVE: ztunnel on every node; no pod restarts beyond the namespace label.
2. Check the mesh's own telemetry: which connections are still plain text? Fix callers, then STRICT per namespace.
3. AuthorizationPolicy per ServiceAccount = the NetworkPolicy flows (ADR-028) at L4; keep both.
4. Waypoint only for services that need L7 policy (weights, header routes, path authorization).
5. Retries: disable the mesh's default retry policy for routes the app retries (Istio retries by default),
   or remove the app's — decide per route, write it in the service's README.
6. Replace the service tokens on `/internal/*` with identity-based authorization only after STRICT everywhere.
