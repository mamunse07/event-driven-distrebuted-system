# ADR-020: Security baseline — argon2id, strict token claims, edge headers, static checks in CI

- **Status:** Accepted — Part 24
- **Deciders:** platform, checkout
- **Related:** ADR-019 (authentication), ADR-010 (gateway), `docs/architecture/security.md`, `labs/part-24/`
- **Amends:** ADR-019 decision 2 (scrypt → argon2id for new hashes)

## Context

Parts 1–23 added controls one by one. Part 24 reviews them against the OWASP API Security Top 10 (2023).

The review found four concrete weaknesses:
1. `service-kit` verified signature, `iss` and `aud`, but **accepted a token without `exp`** (a token that never expires, if the signer ever produced one).
2. The gateway had CSP **disabled** (Part 22) and no `Cache-Control` on authenticated responses, so a shared cache or the browser's back button could keep a customer's order list.
3. Nothing stopped a future change from building SQL by string concatenation or committing a secret; both depended on review alone.
4. Login capacity (ADR-019 revisit trigger): scrypt N=2^15, p=3 costs 242 ms per check; 32 concurrent logins ran at 8 checks/s, the slowest waited 4 s.

## Decision

1. **argon2id for new password hashes** (package `argon2`, prebuilt binaries for Linux glibc/musl, macOS, Windows).
   - Default m=19 MiB, t=2, p=1: OWASP's minimum argon2id setting. Configurable (`ARGON2_MEMORY_KIB`, `ARGON2_TIME`).
   - Stored in the standard PHC format (`$argon2id$v=19$m=…`).
   - `verify` accepts argon2 **and** Part 23 scrypt hashes; `needsRehash` upgrades a hash at the next successful login. No forced password reset.
   - Unknown formats never verify.
2. **Required claims:** every verifier requires `exp`, `iat`, `sub` in addition to `iss`, `aud`, ES256.
3. **Edge headers:** HSTS 1 year with subdomains; CSP `default-src 'none'; frame-ancestors 'none'` (the API serves JSON, no HTML); `Cache-Control: no-store` on every non-public route.
4. **Log redaction** extended to access/refresh tokens, client secrets and passwords at any depth used in ShopFlow.
5. **Static checks in CI:** `tools/security-lint.js` and `tools/secret-scan.js` (`npm run check:security`). An exception is an explicit, reviewed comment in the code.
6. **SSRF rule** for any future feature that fetches a client-supplied URL: host allow-list, block private and link-local ranges after DNS resolution, no redirects.

## Options considered for passwords

| | scrypt (keep) | **argon2id m=19 MiB t=2** | argon2id m=46 MiB t=1 |
|---|---|---|---|
| OWASP | equivalent minimum | first choice, minimum | first choice, equivalent |
| ms per hash (lab, 2 cores) | 242 | **34** | 59 |
| Memory per concurrent check | 32 MiB | 19 MiB | 46 MiB |
| Dependency | none (Node crypto) | native add-on | native add-on |

## Consequences

- ✅ Login capacity 8 → 72 checks/s in the lab (32 concurrent logins; the slowest waited 4 s → 0.44 s).
- ✅ Existing users migrate silently; a scrypt hash that never logs in again stays scrypt (still OWASP-equivalent).
- ✅ Injection and secret leaks are caught before review, not only in review.
- ❌ **A cheaper hash for us is a cheaper guess for an attacker on the same CPU.** OWASP rates both settings as equivalent, because a GPU attacker is limited by memory per guess, not by our CPU time. If that trade-off is not acceptable, raise `ARGON2_MEMORY_KIB`; the capacity gain shrinks accordingly.
- ❌ A native dependency: an image for an unsupported platform must compile it (build tools in the build stage, Part 34).
- ❌ The static checks are regex-based: they catch the common shapes, not every one. They complement review and tests; they do not replace them.

## When to revisit

- Node's own `crypto` offers argon2 as stable: drop the native dependency.
- All active users rehashed (query `password_hash LIKE 'scrypt$%'` on active accounts = 0): remove the scrypt verify path.
- A feature fetches client-supplied URLs: implement decision 6 before it ships.
- A CodeQL/Semgrep-class scanner is adopted: retire `security-lint.js` rules it covers.
