# Who may do what — roles, scopes and where each rule is enforced (Part 23)

ShopFlow has two kinds of callers, and every token says which one it is:

| Caller | Token `sub` | Carries | Issued by |
|---|---|---|---|
| **User** (customer, staff) | `usr_<uuid>` | `roles` | `POST /auth/login`, `/auth/refresh` (15 min) |
| **Service** | `svc:<client-id>` | `scope` (space-separated) | `POST /oauth/token`, client credentials (5 min) |

A service token never has roles; a user token never has scopes (`@shopflow/service-kit` enforces both).

## Roles (RBAC)

| Role | Who | Granted by |
|---|---|---|
| `customer` | everyone who registers | registration (default) |
| `ops` | warehouse and support staff | `tools/auth-admin.js grant-role` (audited) |
| `admin` | catalogue managers, platform team | `tools/auth-admin.js grant-role` (audited) |

Roles are read from `auth_db` at every refresh: a grant or revoke reaches the user within one access-token TTL (15 min).

## Endpoint matrix

| Endpoint | customer | ops | admin | service scope | Gateway (coarse) | Service (coarse + fine) |
|---|---|---|---|---|---|---|
| `GET /products…`, `GET /search` | public | public | public | — | public | — |
| `GET/POST/PATCH /admin/products…` | — | — | ✅ | — | role | role |
| `POST /orders` | ✅ | — | — | — | role | role; customer = token `sub` |
| `GET /orders` (my orders) | ✅ | — | — | — | role | role; only own orders |
| `GET /orders/{id}[/timeline]` | own | — | any | — | role | role + **ownership** (BOLA → 404) |
| `GET/POST /admin/inventory/{sku}…` | — | ✅ | ✅ | — | role | role; actor = `sub` in the stock ledger |
| `POST /auth/logout` | own | own | own | — | role | family must belong to `sub` |
| `GET /internal/prices` | — | — | — | `catalog.prices:read` | **not routed** | scope |
| `POST /payments/webhooks/payfast` | — | — | — | — (HMAC) | `auth: none` | signature |

## Service clients

| Client | Scopes | Calls |
|---|---|---|
| `order-service` | `catalog.prices:read` | product-service `GET /internal/prices` |

New client: `tools/auth-admin.js create-client <id> <scope…>`; the secret goes into the caller's secret store, never into Git.

## Rules

1. **Deny by default.** A route without an explicit role or scope is not routed (gateway) and not served (service).
2. **The gateway checks the role, the service checks it again AND the ownership.** The gateway never knows who owns an order.
3. **Least privilege for services:** one client per service, scopes per endpoint, not per service.
4. **A new role or scope is a change to this file**, reviewed like code.
