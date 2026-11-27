# ADR-002: A waiting room that admits at the rate commerce can sell, with signed admission tokens

- **Status:** Accepted — Appendix C (EventPass reference answer)
- **Deciders:** platform, commerce
- **Related:** ADR-001, `../../capacity.js`, ShopFlow (Redis is never a source of truth, Part 21), ShopFlow Part 38.13 (shedding)

## Context

At the largest on-sale 500 000 people arrive in 10 minutes (833/s) for 24 000 orders. Selling over the organiser's
20 minutes needs 20 orders/s, 40 admitted shoppers/s at 50 % conversion: 21 arrivals per admission slot. Letting
everyone in would put 833 shoppers/s on seat holds and turn fairness into "whoever retries fastest"; shedding (ShopFlow
Part 25) would reject at random.

## Decision

1. **Admit at a configured rate** per on-sale (default: orders/s target ÷ conversion), adjusted by commerce's own
   signal (hold p99, error ratio) — never faster than commerce sells.
2. **Position = arrival order**, issued by admission-service; positions in Redis (sorted set, AOF), status served from
   the edge cache with a 30 s poll — 16 667 reads/s must never reach a database.
3. **Admission token:** an Ed25519-signed token (event, user, expiry 15 min) that edge-gateway and commerce-core verify
   locally. Commerce never asks admission-service anything (no sync dependency).
4. **Losing Redis is a known, accepted failure:** positions are lost, the room re-queues by arrival again, and the
   on-sale pauses admissions (fail closed) — never "admit everyone". Tokens already issued stay valid.

## Alternatives considered

- **A CDN-vendor waiting room:** quickest to adopt; fairness and pacing rules are the vendor's, the admission signal
  from commerce is harder to wire. A good first choice if the team is smaller.
- **Database-backed queue:** durable positions, but 833 inserts/s and 16 667 reads/s on the database that also sells.
- **No queue, shed load:** unfair and noisy; retries amplify (ShopFlow Part 25.2).

## Consequences

- Commerce-core is sized for 40 shoppers/s, not 833/s.
- A Redis loss during an on-sale is visible to customers (re-queue) — the runbook says so, and it is drilled.

## Revisit when

- An on-sale's arrivals exceed 2 000/s, or the edge cache hit ratio for status falls below 95 % → move status to the CDN vendor.
- More than 1 Redis loss per 50 on-sales → durable positions (in PostgreSQL) or the vendor's waiting room.
