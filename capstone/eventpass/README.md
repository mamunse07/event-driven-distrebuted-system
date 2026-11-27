# Capstone — EventPass (Appendix C)

Design the platform of an EU concert-ticketing company with what the 44 Parts taught. Not ShopFlow: a different
domain, where the hard resource is a unique seat, the load arrives all at once, and the last step happens in a
stadium with a bad network.

## The brief

**Business.** EventPass sells tickets for concerts and festivals in the EU, priced in EUR. Organisers publish events
with seat maps (assigned seats) or standing areas (a quantity). Fans buy on the web, in the mobile app, and through
partner sites (a partner API). After the sale, fans may resell a ticket to another fan at a price capped by the organiser.
At the venue, ticket holders are scanned at the gates.

**Numbers you are given.**

| | |
|---|---|
| tickets per year | 40 million, 2.5 per order on average, across about 25 000 events |
| busiest day | 2 % of the year's tickets |
| largest on-sale | one stadium show: 60 000 seats; 500 000 people arrive in the first 10 minutes |
| conversion | half of the shoppers who reach the seat map complete an order |
| organiser's rule | a sell-out over at least 20 minutes is fine; "sold out in 2 minutes, then seats reappear" is not |
| payment provider | card payments via hosted fields (the card never touches EventPass); authorisation p99 2 s — to be confirmed |
| entry | 60 000 people, 40 % of them in the busiest 30 minutes, 40 lanes; the stadium network fails under load |
| people | three product teams (commerce, access, discovery) and three platform people |
| region | one EU region; GDPR applies |

**Requirements.**

1. No seat is ever sold twice; no fan is charged without a ticket.
2. During an on-sale, people are served in arrival order, and the shop does not fall over.
3. Availability shown to fans is true within minutes, never "sold out" while half the seats are only held.
4. Entry keeps working when the stadium network does not.
5. Resale cancels the seller's ticket and issues a new one atomically from the fan's point of view.
6. The platform must be operable by three platform people.

## What you deliver

A directory shaped like `reference/` (that is the answer — try it yourself first):

| file | what |
|---|---|
| `capacity.js` | your numbers, derived from the brief, exported as `capacity()` |
| `docs/architecture/catalog.yaml` | services, teams, databases, events, commands, event exchanges — ShopFlow's catalog schema |
| `packages/contracts/schemas/{events,commands}/*.json` | one schema per message |
| `docs/adr/ADR-NNN-*.md` + `README.md` | at least five decisions, ShopFlow's ADR format; the index generated |
| `docs/architecture/maturity.yaml` | `extends: docs/architecture/maturity.yaml`; built and needed per pattern, with evidence |
| `docs/architecture/slos.yaml` | user-journey SLOs, ShopFlow's format |

Cite ShopFlow's decisions by name and Part ("ShopFlow's outbox, Part 17"), never by a bare ADR number: inside your
directory, `ADR-017` would mean your own seventeenth ADR, and the checker treats it so.

## How it is scored (100 points)

**Automated, 40 points** — `node tools/capstone-check.js --dir <your directory>`:

| | points |
|---|---|
| a capacity model with at least 8 derived numbers | 10 |
| the catalog passes ShopFlow's architecture rules (R1–R12) | 10 |
| at least 5 ADRs, 0 errors, a fresh index, ≥ 80 % of revisit triggers with a number | 10 |
| every pattern on the maturity model, nothing under-built | 5 |
| every product team owns a journey SLO | 5 |

**Reviewer, 60 points:**

| | points | what a full score shows |
|---|---|---|
| the hot resource | 15 | the seat-hold design follows from Little's law on the brief's numbers; hold length per sale type; no lost or doubled seat |
| admission | 10 | the admission rate is derived from what commerce can sell; fairness defined and measured; the waiting room's own failure decided |
| consistency | 10 | where the transaction boundary is and why; the one remote step (payment) with deadline, status query, refund of a late success |
| entry | 10 | offline validation, copy resistance, the duplicate window bounded and accepted in writing |
| not over-built | 10 | every split, broker and platform choice cites a trigger from the brief's numbers; at least one thing explicitly NOT built, with its trigger |
| operations | 5 | the launch blockers of Part 43 answered for EventPass: who is paged, which restore is timed, what a poison message stops |

A submission that scores 40/40 automatically and builds everything at Level 3 loses the "not over-built" points;
a submission that is small and fast but sells a seat twice loses the hot-resource points. Both are the book's point.
