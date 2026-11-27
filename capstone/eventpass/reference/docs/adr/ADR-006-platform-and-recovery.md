# ADR-006: ECS Fargate, PostgreSQL per deployable, DR tiers — the ShopFlow V2 platform, sized for EventPass

- **Status:** Accepted — Appendix C (EventPass reference answer)
- **Deciders:** platform
- **Related:** ShopFlow (Kubernetes vs ECS, Part 32; database baseline, Part 27; DR as code, Part 37; Version 2, Part 43)

## Context

Six deployables, three platform people, one region (EU). Money and seats need RPO 0; tickets must survive a region
loss within a day (people still go to concerts).

## Decision

1. **ECS Fargate** for the six deployables; images, digests, signatures and canaries as in ShopFlow (delivery pipeline, Part 35).
2. **PostgreSQL** for commerce_db, payment_db, access_db, discovery_db; commerce and payment Multi-AZ with a
   synchronous standby (RPO 0); access with async standby plus PITR.
3. **Identity bought, not built:** a managed IdP (OIDC) for customers; the edge verifies its JWTs.
4. **DR tiers as code** (ShopFlow: DR as code, Part 37): tier-1 commerce_db, payment_db, access_db (entry depends on it); the
   signed tickets on phones and scanners keep entry working during an access-service outage (ADR-005).

## Alternatives considered

- **EKS:** per-pod policies and operators, at the cost of one person's time (ShopFlow Part 42.11) — not needed at 6 deployables.
- **Own identity service:** ShopFlow built one to teach it; EventPass has a mobile app, a web app and a partner API
  — three client types — and buys identity.

## Consequences

- The platform is ShopFlow V2's, so its runbooks and checks apply.
- The IdP is a tier-1 external dependency for login, not for entry (tickets are offline-valid).

## Revisit when

- More than 10 deployables, or an auditor requires per-pod network policy → Kubernetes.
- Revenue per hour of downtime makes a 24 h region RTO unacceptable for commerce → pilot light in a second region.
