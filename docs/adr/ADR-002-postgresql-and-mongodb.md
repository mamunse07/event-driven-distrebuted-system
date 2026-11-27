# ADR-002: PostgreSQL as the default store; MongoDB for document-shaped data

- **Status:** Accepted — Part 6 (written in Part 6's text; the file never reached the repository and was restored in Part 41 from it, with a Part 41 review note)
- **Deciders:** platform, all service teams
- **Related:** ADR-005 (database per service), ADR-009 (inventory ledger), ADR-017 (outbox), ADR-034 (DR catalog), Part 6.2

## Context

Each service owns its database (ADR-005). We need a default engine and a rule for exceptions, without paying
the operational cost of many engines: backup, restore, monitoring, tuning and on-call knowledge for each.

## Options

| Option | Pros | Cons |
|---|---|---|
| 1. PostgreSQL everywhere (JSONB for flexible data) | one engine to operate; JSONB covers variable attributes | catalog/search documents less natural; no native sharding |
| 2. MongoDB everywhere | one engine; flexible | weak fit for inventory/payment invariants (cross-document locking) |
| 3. PostgreSQL default + MongoDB where data is document-shaped | best fit per workload; two engines | two engines to operate; the team must know both |
| 4. PostgreSQL + MySQL + MongoDB (team preference) | team autonomy | three engines; triple the operational knowledge |

## Decision

Option 3. PostgreSQL for every service with cross-entity invariants or ledgers (auth, user, inventory, order,
payment, reporting). MongoDB for the catalog, the search read model and the notification log. MySQL is not used.

## Consequences

- ✅ Inventory and payment correctness ride on PostgreSQL constraints and row locks (Part 20's ledger, Part 18's keys).
- ✅ Catalog variants are one document; search documents are denormalized naturally.
- ⚠️ Two backup/restore/monitoring stacks; MongoDB transactions need a replica set everywhere.
- ⚠️ The product outbox lives in MongoDB — the Part 17 publisher has a MongoDB variant.
- **Part 41 review:** notification's log is still IN MEMORY (`in-memory-delivery-log.js`, Part 9); the MongoDB
  store is declared in `docs/dr/catalog.yaml` (`notification_db`, RPO "lost") but not built. Either build it or
  change the declaration — tied to ADR-036's notification decision.

## Revisit when

- PostgreSQL JSONB proves sufficient for the catalog in a spike (then drop MongoDB: one engine fewer).
- Search needs relevance features MongoDB lacks — more than 1 complaint a month about result ranking (OpenSearch, Part 44).
- A third engine is proposed for any service (it needs its own ADR and an owner for its operations).
