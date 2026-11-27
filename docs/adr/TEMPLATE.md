# ADR-NNN: <the decision, as a sentence — not the question>

- **Status:** Proposed — Part/PR <where it is decided>   (Accepted | Proposed | Superseded by ADR-X | Deprecated; "Amends ADR-X (…)" / "amended by ADR-Y (…)" — both sides)
- **Deciders:** <roles, not names>
- **Related:** <ADR-…, files, labs>

## Context

What forces this decision now: the requirement, the numbers, what a lab or an incident showed. No solution here.

## Options

| Option | Fit | Cost |
|---|---|---|
| A. … | | |
| B. … | | |

(Include "do nothing" when it is a real option.)

## Decision

The chosen option and its rules, numbered, each one checkable. Say what is enforced by a tool and where.

## Consequences

- ✅ what gets better
- ❌ what it costs, what becomes harder, what we accept

## Revisit when

- Triggers with a NUMBER where possible ("> 20 services", "more than once a quarter", "p99 > 5 ms"), so a review
  can answer "has it fired?" from data, not from a feeling. `node tools/check-adrs.js` warns when none has one.
