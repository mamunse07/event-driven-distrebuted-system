# HTTP API: contract, evolution, deprecation (Part 36)

Decision: ADR-033 (amends ADR-010). Documents: `docs/api/*.openapi.yaml`. Gate: `npm run check:api`
(`tools/api-diff.js`). Provider checks: `services/<svc>/test/contract/openapi-provider.test.js`. Labs: `labs/part-36/`.

## Is my change breaking?

| Change | Request side (clients send) | Response side (clients read) |
|---|---|---|
| new optional field / parameter | ✅ additive | ✅ additive (clients ignore unknown fields) |
| new required field / parameter, optional → required | ❌ breaking — or the contract step of a dated deprecation | — |
| field / parameter removed | ⚠ query: ignored from now on · ❌ body: it is strict, old clients that send the field get 400 | ❌ breaking — unless deprecated and past `x-sunset` |
| type changed, enum value removed | ❌ | ❌ |
| enum value added | ✅ | ❌ (clients switch over enums) — unless documented as extensible |
| limit loosened (maxLength 100 → 200) | ✅ | ❌ (a client buffer may be sized for 100) |
| limit tightened, new `pattern` | ❌ (even when "the server already did that" — say it in the text) | ✅ |
| new error status (4xx/5xx) | — | ✅ additive (tolerant readers treat unknown errors like their class) |
| new success status, removed 2xx | — | ⚠ / ❌ |

`info.version`: patch = wording, minor = any contract change, major = never in place (a new `/api/v2` document).

## Rules for every list endpoint

- Keyset pagination, cursor from `@shopflow/service-kit` (`createCursorCodec`): bound to filters + sort, versioned,
  legacy formats readable during a change. `{ data, nextCursor }`; `nextCursor: null` = end. No totals.
- Filters and sorts: an allow-list; each one has an index that covers it (`labs/part-36/pagination-lab.js`).
- Unknown query parameters are ignored; unknown body fields are 400 (Part 24).

## Deprecating something

1. Document it: `deprecated: true` + `x-sunset` (date) or `x-removed-in` (major); for a request SHAPE an
   `x-shopflow-deprecations` entry (`feature`, `since`, `sunset`, `doc`, `allowsAfterSunset`) — the same in code.
2. Announce it: `Deprecation` / `Sunset` / `Link` headers (route: gateway route table; shape: the service).
3. Watch it: `sum by (route, client) (increase(gateway_deprecated_responses_total[1d]))`; clients send
   `ShopFlow-Client: web/<v>` / `ios/<v>` / `android/<v>`. A sunset happens only when that is ~0 (ADR-033 windows:
   6 months routes/partners, 90 days own-app request shapes).
4. Contract step, on/after the sunset: CI fails until it is done (`check:api`): remove the thing, the entry,
   bump the minor version; the gateway already answers 410 for a retired route.

## Two-step formats (cursors and anything else a client carries between requests)

| Release | Reads | Issues | Switch |
|---|---|---|---|
| Part 35 | old | old | — |
| Part 36 (now) | old + v1 | old where old can express it (`CURSOR_FORMAT=legacy`) | — |
| once no pod older than Part 36 can run (no rollback target before it) | old + v1 | v1 | `CURSOR_FORMAT=v1` in the overlays' ConfigMap |
| a later release | v1 | v1 | delete the legacy readers |

## The v2 list (breaking changes we want, collected — not shipped one by one)

- order: drop `totalAmount` (use `total`); `currency` only inside `total`.
- search: `items` → `data` (the envelope of every other list).
- search: problem bodies without `type` (it answers `{ title, status, detail }`) — RFC 9457 like the other services.
- `Idempotency-Key` only in the quoted structured-field form? (decide when the IETF draft is an RFC).

## Coverage

| Service | OpenAPI document | Provider check |
|---|---|---|
| order-service | `docs/api/order-service.openapi.yaml` 1.1.0 | ✅ every operation and status |
| api-gateway | (routes: `services/api-gateway/src/routes.js`) | 410 / RateLimit / client label tests |
| product, search, inventory, auth | — next | — |
