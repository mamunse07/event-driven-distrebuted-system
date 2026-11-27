# ADR-005: One database per service; data crosses only as events, commands or an API

- **Status:** Accepted — Part 1 (Part 1.8, enforced from Part 5 by `tools/check-architecture.js`; this file was written in Part 41)
- **Deciders:** platform, all service teams
- **Related:** ADR-002 (engines), ADR-003 (communication), ADR-008 (read models), ADR-023 (instances), ADR-036 (code-level test), Part 6

## Context

A shared database is the most invisible coupling between services: the schema becomes a contract without a
version, a column rename breaks another service at runtime, and one service's heavy query slows the others
(Part 40.2). Microservices only change independently if their data does.

## Options

| Option | Independence | Cost |
|---|---|---|
| A. One shared database and schema | none — every migration is a coordination | cheapest to start |
| B. Shared database, one schema per service, no cross-schema access by rule | logical | one instance's limits shared; the rule needs enforcement |
| C. **One database per service** (its own credentials), data crosses only through APIs, commands and events | full | more databases to operate; no joins across services; eventual consistency |

## Decision

Option C. Each service owns its database and its migrations; no service reads or writes another's tables;
a service that needs another's data keeps its own projection from events (reporting's `order_facts`, search's
documents, inventory's catalog replica) or calls an API. Databases may share an INSTANCE (the production core
cluster holds order, inventory and payment) — never a database, a schema or credentials.

## Consequences

- ✅ Each service migrates alone (Part 28), restores alone (Part 37.2) and scales its store alone.
- ✅ Checked twice: the catalog (R2, `check-architecture.js`) and the code (`architecture-smells.test.js`: 0 cross-service tables).
- ❌ No cross-service joins: reports and searches are projections, with their lag (ADR-008).
- ❌ Shared instances share resources: `max_connections` is one budget (Part 38.10, `check:connections`).

## Revisit when

- A team needs a cross-service query more than once a month that no projection answers (build the projection, or question the boundary — ADR-036).
- The core cluster's connection or CPU headroom falls below 20 % (split the instance, not the rule).
- Two services are merged (Part 40.4): their databases merge with them.
