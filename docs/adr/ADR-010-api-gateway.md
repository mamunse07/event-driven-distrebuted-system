# ADR-010: API Gateway — a thin Node.js edge (routing, auth, limits, ids); no business logic; no BFF yet

- **Status:** Accepted — Part 22 (number reserved in the Part 0 roadmap)
- **Deciders:** platform, storefront
- **Related:** ADR-006 (Redis), Part 1.5 (no ESB), Part 3 (strangler-fig gateway preview), Part 4.6 (zero trust)

## Context

- Clients need one entry point (`/api/v1`) in front of five services with public APIs.
- Part 4 assigned the edge its duties: TLS termination at the load balancer; JWT verification; rate limit; request size limit; CORS.
- Services verify the token again (zero trust).
- Part 1.5 warned that a gateway attracts business logic and becomes the new ESB.

## Options

| | **A. Own gateway: Node.js, Express + http-proxy-middleware** | B. Off-the-shelf proxy (Envoy, Kong, NGINX) | C. Managed (AWS API Gateway, ALB rules) | D. No gateway: LB path rules, each service does everything |
|---|---|---|---|---|
| Routing as reviewed code + tests | ✅ route table is data, 11 tests | config (YAML/Lua/plugins) | console/IaC | LB rules |
| JWT, roles, limits, ids | ~400 lines incl. comments, same libraries as the services | plugins/filters, mature | built-in, per-request price | repeated in 5 services |
| Hop cost (lab, one host) | +0.44 ms proxy; +0.93 ms with JWT + Redis limit | lower (C++/Lua) | network hop to a managed edge | none |
| Operations | one more Node service | a new technology to run and learn | vendor limits (payload, timeouts) | none at the edge, more in every service |
| Lock-in / portability | none | low | high | none |

## Decision

1. **A, deliberately thin.**
   - The gateway knows only the route table: path + method → upstream, plus the edge policy per route (auth mode, roles, timeout, body size, rate-limit exemption, deprecation).
   - No payload transformation, no aggregation, no orchestration, no business validation.
   - Review rule: a gateway change that reads or writes a body field is rejected.
2. **Edge pipeline, in this order:** request/correlation id → CORS → route (404/405 here) → body size (Content-Length) → JWT
   (coarse roles) → rate limit → deprecation headers → proxy (per-route timeout, per-upstream keep-alive agent).
3. **Authentication:** ES256, issuer and audience checked, as in the services; the token is forwarded unchanged and verified again downstream.
   - A token that is sent must be valid, even on public routes.
   - `auth: 'none'` only for signature-authenticated machine callers (PayFast webhook). The Authorization header is dropped there, and the body is streamed byte-exact.
4. **Rate limits:**
   - Authenticated callers: per subject, 600/min. Anonymous callers: per client IP, 120/min.
   - The client IP comes from `trust proxy = TRUST_PROXY_HOPS`; a client-written `X-Forwarded-For` buys nothing.
   - A separate Redis with `noeviction`; when it is down, each instance limits locally at limit ÷ `GATEWAY_INSTANCES`.
   - Business limits (checkout per customer, ADR-006) stay in the services.
5. **Ids:** the edge always creates `x-request-id`, and the correlation id is the same value.
   The client's own id is kept only as `clientRequestId` in the access log.
6. **Versioning:** URI major version (`/api/v1`).
   - Additive changes stay in v1.
   - A breaking change gets `/api/v2/...` beside v1.
   - The deprecated v1 route sends `Deprecation` (RFC 9745), `Sunset` (RFC 8594) and `Link: rel="successor-version"`, for at least 6 months. *(Amended by ADR-033, Part 36: 6 months for routes and anything external clients use; 90 days for a request shape only our own apps use; from the sunset date on, the gateway answers 410.)*
7. **No BFF now.** One web storefront; the API is already shaped per use case.
   - Revisit when a second client (mobile) needs different shapes or aggregation.
   - Then a BFF per client, owned by that client's team, behind this gateway, never inside it.
8. **Readiness** does not include upstream health: one service down must not remove the edge from the load balancer.

## Consequences

- ✅ Unwanted traffic stops at the edge (lab: 3 000 scanner, forged-token and wrong-role requests, 0 reached a service; a flood → 100 of 3 000).
- ✅ One place to read every public route, with its auth mode and timeout (`routes.js`), covered by tests.
- ❌ An extra hop: +0.4–0.9 ms per request in the lab (more across hosts); one more service to deploy and scale (HPA 3–20, Part 4).
- ❌ The JWT is verified twice (gateway + service): ~0.5 ms of CPU each. Accepted for zero trust.
- ❌ Bodies must have a Content-Length (chunked uploads get 411). ShopFlow has no streaming uploads.
- ❌ Services behind LB + gateway see two proxy hops. Their `trust proxy` must be 2 to log the client IP (deployment config, Part 31).

## When to revisit

- **Edge features beyond this list** (WAF rules, mTLS to clients, gRPC, request transformation for partners): Envoy or a managed gateway (Part 44).
- **Gateway CPU dominates** at peak (JWT + proxy in Node): offload TLS and routing to Envoy, and keep auth and limits as a filter or sidecar.
- **A second client type** with different needs: BFF (decision 7).
