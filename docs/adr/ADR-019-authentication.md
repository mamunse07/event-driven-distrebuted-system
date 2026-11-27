# ADR-019: Authentication — own auth-service, ES256 JWT + rotating refresh tokens, client credentials between services

- **Status:** Accepted — Part 23
- **Deciders:** platform, checkout, storefront
- **Related:** ADR-010 (gateway verifies tokens), ADR-006 (Redis for limits), `docs/architecture/rbac.md`, `labs/part-23/`

## Context

Since Part 5 every service has verified ES256 JWTs against a JWKS, with test keys. Part 4 assigned auth-service:
- register, login with brute-force protection, refresh with rotation and reuse detection, logout;
- the JWKS;
- service identity (Part 4.6: "client-credentials JWT, Part 23").

Open questions:
- build it, or use an identity provider;
- how to hash passwords;
- how long tokens live and how they are revoked;
- how keys rotate;
- how one service proves who it is to another.

## Options for who issues tokens

| | **A. Own auth-service (OAuth 2.0 subset)** | B. Managed IdP (Cognito, Auth0, Entra ID) | C. Self-hosted IdP (Keycloak) |
|---|---|---|---|
| Scope | register, login, refresh, logout, JWKS, client credentials: ~600 lines | everything + MFA, social login, compliance reports | everything, heavy to run |
| Fit with the book | every mechanism visible and tested | mechanisms hidden | a large new system to operate |
| Cost | our time + the risk of our own bugs | per monthly active user | ops time |
| Lock-in | none | high (user store, hashes) | low |

## Decision

1. **A, deliberately minimal.**
   - No MFA, no social login, no password reset and no e-mail verification yet. Each is a revisit trigger, not a forgotten item.
   - Services depend only on standard JWT + JWKS (`issuer`, `audience`, ES256), so switching to B or C later changes **auth-service only**.
2. **Passwords:** scrypt, N=2^15, r=8, p=3 (OWASP-equivalent setting, 32 MiB per hash). Parameters are stored with each hash and upgraded at login.
   - Min 10 characters, max 128, a breached/common list, no composition rules (NIST SP 800-63B).
   - Unknown e-mail and wrong password take the same time and give the same answer (lab: 230 ms vs 230 ms; 2 ms without the dummy hash).
3. **Brute force:** login attempts are limited per e-mail (10 / 15 min) and per IP (100 / 15 min).
   - They run on the noeviction Redis (ADR-006 decision 6).
   - If that Redis is down, each instance enforces its share locally.
4. **Access token:** ES256 JWT, **15 min**, claims `sub`, `roles`, `email`, `iss`, `aud`, `jti`.
   - Stateless: logout does not end it. The 15 min TTL is the bound.
5. **Refresh token:** opaque, 32 random bytes; only its SHA-256 is stored.
   - It lives 14 days, the family 60 days.
   - **Every use rotates it.** A rotated token presented again revokes the whole family (reuse detection), with no grace window.
   - Clients must refresh single-flight. Lab: two simultaneous refreshes logged out 50 of 50 sessions; single-flight logged out 0.
   - Roles are re-read at every refresh.
6. **Keys:** one ACTIVE ES256 key; the private key is encrypted at rest (AES-256-GCM, key from the environment).
   - Rotation: PENDING (published) → ACTIVE after `KEY_PUBLISH_BEFORE_USE` → RETIRED, kept published for `KEY_RETIRE_AFTER`.
   - Both timings are asserted at startup against the verifiers' JWKS cache (10 min) and the token TTL. Lab: activating at once → 17/51 rejected (jose), 34/51 (strict cache); publishing first → 0.
7. **Service identity:** OAuth 2.0 client credentials (`client_secret_basic`).
   - Token: `sub: svc:<client>`, `scope`, 5 min; cached by the caller and fetched single-flight.
   - Service-only endpoints live under `/internal/*`, are never routed by the gateway, and check `requireScope`.
   - First use: order-service → product-service `GET /internal/prices`. The public `/products?skus=` lookup is removed.

## Consequences

- ✅ Every service keeps verifying locally (JWKS); auth-service is not on the request path, except login and refresh.
- ✅ Stolen refresh tokens are detected on their first conflicting use; stolen database dumps contain no usable keys or passwords.
- ✅ Product-service knows which service asks for checkout prices, and a customer token cannot.
- ❌ Logout and role revocation take up to 15 min for access tokens. Accepted; a revocation list is a revisit trigger.
- ❌ Password hashing is expensive by design: ~9 checks/s with 4 libuv threads on 2 cores (lab).
  A login flood is a CPU attack, so the IP limit matters, and auth-service needs its own HPA metric (CPU).
- ❌ Strict reuse detection logs out a buggy client that refreshes twice in parallel. Documented for client teams (single-flight).
- ❌ `EMAIL_TAKEN` on registration reveals that an account exists (rate-limited at the gateway). The alternative needs an e-mail flow.
- ❌ Service secrets are long-lived static secrets. ~~mTLS / workload identity (Part 33) replaces them.~~
  **Update (Part 33, ADR-029):** no mesh for now; the replacement, when needed, is projected ServiceAccount
  tokens as client assertions (workload identity without mTLS).

## When to revisit

- **MFA, password reset, e-mail verification, social login:** compare the build cost with option B before building.
- **A requirement for immediate revocation** (fraud, account takeover): a `jti`/`sub` deny-list checked at the gateway, with a TTL of 15 min.
- **More than ~5 service clients**, or a service mesh (Part 33): workload identity (SPIFFE/mTLS) instead of client secrets.
  Part 33: projected ServiceAccount tokens first; SPIFFE/mTLS only when ADR-029's mesh triggers fire.
- **Login CPU > 50 % at peak:** more auth-service replicas; consider argon2id (OWASP's first choice) via a maintained library, or Node's own crypto once it offers it as stable.
