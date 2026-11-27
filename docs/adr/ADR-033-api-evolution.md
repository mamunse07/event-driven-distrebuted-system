# ADR-033: API evolution — additive v1, checked contracts, measured deprecations, two-step formats

- **Status:** Accepted — Part 36
- **Deciders:** platform, all service teams, the web and app teams
- **Related:** ADR-010 (gateway, URI major versions — amended here), ADR-015 (message contracts, Part 14),
  ADR-018 (idempotency), ADR-024 (expand-and-contract for schemas), ADR-031 (pipeline), ADR-032 (flags),
  `docs/architecture/api.md`, `tools/api-diff.js`, `labs/part-36/`

## Context

ShopFlow's HTTP API has one version (`/api/v1`) and three kinds of clients: the web shop (deployed with us), the
iOS and Android apps (installed, old versions live for years), and — later — partners. Part 22.6 gave the
gateway Deprecation/Sunset headers; nothing checked that a change kept old clients working. Part 36's first
run of a provider check found the OpenAPI document already wrong: a 429 body without the `type` its Problem
schema requires, and a 400 on `GET /orders` (since Part 5) that was not documented. A mixed-fleet lab showed
what a rolling deployment does to clients: a new filter silently ignored by old pods, a new cursor format
refused by them.

## Decision

1. **v1 evolves additively; a breaking change is a new major document** (`/api/v2`, beside v1, ADR-010).
   Wanted breaking changes are collected (the "v2 list", `docs/architecture/api.md`); v2 is cut when that list
   is worth a migration, not for one change.
2. **The contract is checked twice in CI.**
   - *Provider check* (per service, `loadOpenApiContract`): every answer of the real app in its tests is
     validated against its document — path, status, content type, body schema, required headers — and every
     documented (operation, status) must be exercised.
   - *Breaking-change gate* (`tools/api-diff.js`, step in `checks`): the PR's documents against the base
     commit's, with Part 14's compatibility rules — request side "new accepts old", response side "old accepts
     new" — plus removed operations/fields/headers, new required parameters, removed 2xx. `info.version` must
     follow (minor for additive). Regexes cannot be compared: a new `pattern` counts as breaking.
3. **Deprecation is measured, dated and enforced.**
   - Every deprecated thing has `x-sunset` (a date) or `x-removed-in` (a major); a request-shape deprecation is
     an `x-shopflow-deprecations` entry, identical in code (provider test). CI fails once a sunset has passed
     and the thing is still there — the contract step cannot be forgotten.
   - Windows: **6 months** for routes and anything partners use (ADR-010); **90 days** for a request shape
     only our own apps send. Response fields and headers: a server cannot see which ones a client reads, so
     their sunset needs the share of requests from app versions that still read them below 0.5 % for 14 days.
   - Clients send `ShopFlow-Client: <name>/<version>`; the gateway counts responses with `Deprecation` by route
     and client (`gateway_deprecated_responses_total`). On the sunset date the gateway answers **410** for a
     retired route; a request shape is refused by the service (here: 422 `EXPECTED_TOTAL_REQUIRED`).
4. **Lists:** keyset cursors in one shared format (`@shopflow/service-kit`), **bound to their filters and sort**
   (400 `CURSOR_QUERY_MISMATCH`), versioned; no total counts; filters and sorts are an allow-list and each one
   has an index (lab: a rare status without one read 500 000 rows for an empty page). Envelope
   `{ data, nextCursor }` (search's `items` stays until v2).
5. **Idempotency and rate limits are contract:** `Idempotency-Key` bare or quoted (IETF draft form), retries
   after 429/503 reuse it; rate limits as draft-11 `RateLimit-Policy` / `RateLimit` with **named** policies so
   the gateway's and a service's limits are both visible, 429 with `Retry-After` and `violated-policies`. The
   older `RateLimit-Limit/-Remaining/-Reset` stay until their sunset (2027-06-01).
6. **Zero downtime = two steps for anything a client carries between requests.** A release first READS a new
   format and keeps ISSUING the old one (cursors: `CURSOR_FORMAT=legacy`); only when no older pod can run
   again — no rollback target older than that release — does it switch (`CURSOR_FORMAT=v1`, a config change).
   **Clients use a new request feature only after the server release is complete everywhere** (old pods
   silently ignore an unknown query parameter and refuse an unknown body field).
7. **Request validation stays strict for bodies** (unknown fields → 400, Part 24 mass assignment) and **lenient
   for query parameters** (unknown → ignored). Clients are tolerant readers of responses.

## Alternatives considered

| | Chosen | Alternative | Why not |
|---|---|---|---|
| Versioning | URI major, additive within | date-based versions (Stripe-style) | per-version transforms on every response; worth it with many external integrators, not with three own clients |
| Breaking-change detection | own `api-diff.js` on Part 14's checker (~300 lines, tested) | oasdiff, openapi-diff | the same rules as events, and the deprecation/sunset logic is ours; revisit when the documents use features the checker refuses |
| Provider check | tests validate real responses | Pact for HTTP (consumer-driven) | no consumer team writes pacts yet; the OpenAPI document is the shared contract. Revisit with partners |
| Pagination | keyset, bound cursor | offset/page numbers | lab: page 5 000 = 61 ms and a full scan vs 0.04 ms; 5 of 20 rows repeated after 5 inserts |
| Totals | none | `total` on every page | a count per page; clients show "more" instead |

## Consequences

- ✅ The provider check found two real mismatches on its first run; the gate stopped my own "harmless"
  narrowing (a `maxLength` documenting existing behaviour reads as breaking — and for a client that was never
  refused, a documented limit is new).
- ✅ The lab walked one change through its life: required too early → refused; on the sunset date with the
  entry still there → refused; done properly → passes.
- ❌ The mixed-fleet lab: during a rollout a new filter is ignored by old pods — a client that uses it at once
  shows wrong data. Only the ordering rule (6) prevents it; nothing technical enforces it for the web shop.
- ❌ Two steps for formats mean a release where the new format is read but not issued, and a config change to
  remember (`CURSOR_FORMAT`, `docs/architecture/delivery.md`).
- ❌ Only order-service has a checked OpenAPI document; product, search, inventory and auth are next.

## Revisit when

- The first partner integration → Pact for HTTP or published SDKs; consider date-based versions.
- The v2 list has more than ~5 entries, or one of them blocks a product change → cut v2.
- `api-diff.js` refuses a document feature (oneOf, discriminators) → adopt oasdiff with our rules on top.
