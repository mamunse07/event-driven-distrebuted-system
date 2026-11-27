# ADR-001: Boundaries follow the three teams, plus two splits with a measured reason

- **Status:** Accepted — Appendix C (EventPass reference answer)
- **Deciders:** architecture, the three team leads
- **Related:** `../architecture/catalog.yaml`, `../../capacity.js`, ShopFlow Part 42.2 (the maturity model's triggers)

## Context

EventPass has three product teams (commerce, access, discovery) and three platform people. Part 42's trigger for a
service per context is "more than 2 teams": met. But "a service per bounded context" would give commerce alone five
services (events, seat inventory, holds, orders, pricing) that change together on every on-sale feature.
Two loads differ by orders of magnitude from the rest (`capacity.js`): 833 arrivals/s and 16 667 queue-status reads/s
at an on-sale, against 20 orders/s.

## Decision

1. **One deployable per team-owned area:** commerce-core (a modular monolith: events, seat inventory, holds, orders,
   pricing, resale), access-service (tickets, entry), discovery-service (event pages, search).
2. **Two splits with a measured reason:** admission-service (the waiting room: ≥ 40× the arrival rate of anything
   behind it, and it must stay up when commerce is saturated) and payment-service (the PSP's pace and the money path's
   retries, the reason ShopFlow's Version 2 keeps it separate, Part 43).
3. Inside commerce-core the ShopFlow V2 module rules apply: one schema per module, `api.js` as the only entry, events
   through the outbox to in-process handlers.

## Alternatives considered

| | Deployables | Fits the triggers | Cost |
|---|---|---|---|
| A. One modular monolith | 1 | no: 3 teams, and the waiting room would share a process with checkout | lowest |
| **B. Team areas + two measured splits** | **6** | **yes** | **one network boundary per split** |
| C. Service per bounded context | ~11 | yes, but commerce's contexts change together | 5 services for one team, a saga across them |

## Consequences

- A hold and its order are one local transaction (no saga between inventory and orders — ADR-003).
- Commerce owns the on-sale's critical path end to end; the other teams consume its facts.
- The waiting room can fail open or closed without touching commerce-core (ADR-002).

## Revisit when

- A fourth team takes a module of commerce-core, or a module changes weekly on its own for more than 3 months → split it.
- Resale exceeds 20 % of orders, or gets its own team → resale-service.
- admission-service's load falls below 5× commerce's at the largest on-sale → fold it into the edge.
