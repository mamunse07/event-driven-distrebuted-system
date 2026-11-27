# ADR-029: No service mesh for now — triggers to adopt one, and Istio ambient as the first candidate

- **Status:** Accepted — Part 33
- **Deciders:** platform, engineering lead, security
- **Related:** ADR-007 (EKS: "no service mesh until justified"), ADR-019 (service tokens), ADR-021 (resilience
  policy: one owner per policy), ADR-025 (observability), ADR-028 (NetworkPolicies), `docs/architecture/service-mesh.md`,
  `labs/part-33/`

## Context

A service mesh moves service-to-service concerns out of the applications into proxies that a control plane
configures: mutual TLS with workload identities, authorization by identity, retries, timeouts, outlier
detection, traffic splitting, and uniform L7 metrics and traces.

What ShopFlow already has for each of those, without a mesh:

| Concern | Today | Where |
|---|---|---|
| Who may talk to whom (network) | default-deny NetworkPolicies, named flows | ADR-028 |
| Who is calling (identity) | service tokens (client credentials) on the one internal API that needs it: order → product prices | ADR-019, Part 23.5 |
| Encryption in transit | TLS at the edge (ALB) and to every managed store (RDS, MQ, MSK, ElastiCache); pod-to-pod HTTP is plain inside the VPC | Parts 23, 32 |
| Timeouts, retries, retry budget, breaker, deadline | `@shopflow/resilience`, one shared package, every service is Node.js | ADR-021 |
| RED metrics, traces | in every service (prom-client, OpenTelemetry) | ADR-025 |
| Canary releases | a second Deployment behind the same Service (pod-count share) | ADR-028 |

Nine services, one language, a platform team of two (part-time). The Part 33 lab built a mesh data plane by
hand (Envoy 1.36 sidecars, a lab CA, SPIFFE identities per ServiceAccount, on k3s) and measured it.

## What the lab showed (single node, 2 vCPU — relative, not absolute numbers)

- **Cost:** two sidecars on the path added ~1.5–1.7 ms at p50 and ~21–32 ms at p99 at 200 req/s, and about
  1.4–1.6 CPU-ms per request (the two proxies together used more CPU than the product app). Each proxy held ~15 MiB
  with a six-listener static config; Istio publishes 0.20 vCPU and 60 MB per sidecar at 1 000 req/s (1.24).
- **Identity works and is cheap to get wrong:** no client certificate → handshake refused; a valid certificate
  with the wrong identity → `403 RBAC: access denied`; a forged `x-forwarded-client-cert` header was replaced by
  the sidecar. But the app port had to be bound to 127.0.0.1 — with a sidecar alone, a pod that listens on
  0.0.0.0 can still be reached in plain text (a mesh fixes this with traffic redirection and a STRICT mode).
- **Retries multiply:** during an outage, app retries without budget/breaker × Envoy's 2 retries reached the
  failing service **4.3×** per call (Envoy's default max 3 concurrent retries capped the theoretical 6×);
  with today's app policy (budget + breaker) the same outage cost **0.04–0.12** requests per call.
- **Outlier detection is the one thing our client cannot do:** with one of two product pods failing every
  request, the app's per-dependency breaker never opened (42 % failures < its 50 % threshold) and 42.5 % of calls
  failed for the whole run; Envoy ejected the bad pod after 5 errors (1 failed call of 2 000), and retries to
  another pod also reached 100 %.
- **Weighted split:** 95/5 gave the canary 4.7–5.5 % of requests independent of pod count; the pod-count
  canary got 33 %, so a broken canary failed 666 of 2 000 calls instead of 93.

## Decision

1. **No service mesh now.** Its unique benefits (mTLS everywhere, per-pod outlier detection, weighted
   routing) do not answer a current requirement, and its cost is permanent: a control plane to upgrade with
   every Kubernetes upgrade, certificate infrastructure, proxy CPU/memory on every pod, and a second place where
   retries and timeouts live.
2. **One owner per policy (ADR-021, now enforced in review):** retries, timeouts and budgets stay in
   `@shopflow/resilience`. If a mesh arrives, the mesh's retries are turned **off** for routes the app already
   retries, or the app's are removed — never both.
3. **Close the gap the lab exposed without a mesh:** per-pod failure is handled by readiness (a pod failing its
   dependency checks leaves the Service, Part 32) and by the SLO alerts (Part 30); the breaker threshold stays
   50 % — a half-broken dependency is an incident, not something a client hides.
4. **Adopt a mesh when any trigger fires** (reviewed every quarter with the architecture review):
   - a requirement to authenticate and encrypt **all** in-cluster traffic (auditor, customer contract,
     zero-trust programme, card data entering our services);
   - **more than ~20 services or a second language runtime** (the shared resilience library stops covering
     everyone);
   - **multi-cluster** (a second region, Part 37.3) — identity and discovery across clusters;
   - weekly **weighted canaries across many teams** that pod-count canaries and Argo Rollouts cannot cover;
   - more than ~5 internal callers needing identity **and** projected ServiceAccount tokens are not enough
     (ADR-019's trigger; see below).
5. **First candidate when triggered: Istio in ambient mode** — ztunnel (per node, L4: mTLS + identity +
   L4 authorization) for every pod, waypoint proxies only for the services that need L7 policy. Start in
   permissive mode, measure, then STRICT, namespace by namespace.

## Alternatives considered

| | Istio ambient | Istio sidecar | Linkerd | Do nothing more (chosen now) |
|---|---|---|---|---|
| mTLS + identity | ztunnel per node, no pod change | Envoy per pod | Rust micro-proxy per pod | service tokens on one API, NetworkPolicy |
| L7 (retries, splits, authz by path) | only where a waypoint is deployed | everywhere | everywhere | in the app (`@shopflow/resilience`) |
| Cost (Istio 1.24 numbers) | ztunnel 0.06 vCPU / 12 MB per 1 000 req/s; waypoint 0.25 / 60 MB | 0.20 vCPU / 60 MB per sidecar | small (not measured here) | none |
| Releases | open source, stable (ambient GA since 1.24, Nov 2024) | same | open source = weekly edge builds; stable builds via Buoyant Enterprise, paid in production for companies ≥ 50 employees (since 2.15, Feb 2024) | — |
| Operations | most features, most to learn | same + sidecar injection, restarts on upgrade | simplest to run | nothing new |

- **AWS App Mesh:** discontinued (end of support 30 Sep 2026); AWS points to VPC Lattice / ECS Service Connect.
- **Amazon VPC Lattice:** managed service-to-service networking with IAM auth, without proxies in the pods;
  ties the policy model to AWS. Re-evaluate alongside Istio ambient if a trigger fires.
- **Replacing static service secrets without a mesh (ADR-019):** Kubernetes projected ServiceAccount tokens
  (audience-bound, ~1 h) presented to auth-service as client assertions, verified against the EKS OIDC issuer.
  This gives workload identity for L7 authorization without mTLS — the first step if the number of internal
  callers grows.

## Consequences

- ✅ No new moving part; the cluster stays "boring" (ADR-007). Upgrades remain Kubernetes + add-ons.
- ✅ Retries keep a single owner with budget and breaker — the configuration that cost the least during an outage.
- ❌ Pod-to-pod traffic inside the VPC stays unencrypted HTTP. Accepted: the VPC is private, NetworkPolicies
  limit flows, no card data or passwords cross it (card data stays at the payment provider; passwords only
  reach auth-service through the gateway). This is the first assumption an auditor will challenge.
- ❌ A bad pod behind a healthy Service is not ejected by clients; readiness and alerts must catch it.
- ❌ Canary share = pod share (≥ 1 pod of N). For 5 % canaries we need ≥ 20 pods or Argo Rollouts with
  traffic routing (Part 35.5; it needs an ingress or mesh that can split by weight).

## Revisit when (Part 41)

Decision 4's triggers, here so the index finds them (reviewed every quarter); any one is enough:
- a requirement to authenticate and encrypt 100 % of in-cluster traffic (auditor, contract, card data in our services);
- more than ~20 services or a second language runtime;
- more than 1 cluster (a second region);
- weighted canaries across many teams every week;
- more than ~5 internal callers needing identity, where projected ServiceAccount tokens are not enough (ADR-019).
