# ShopFlow — incident response (Part 30)

An incident is any unplanned event that spends error budget fast enough to page, or that could hurt customers'
money or data (a duplicate charge, a leak) even when no SLO notices. Small team, so roles are hats, not people.

## Severities

| Sev | Example | Response |
|---|---|---|
| SEV1 | checkout down or charging wrongly; data exposed | page, incident commander now, status page within 15 min, all hands |
| SEV2 | an SLO page (burn ≥ 6×); a degraded journey with a workaround | page, incident commander, internal updates every 30 min |
| SEV3 | ticket-level burn, a cause alert with no customer impact yet | working hours, the owning team |

When in doubt, declare higher and downgrade. Declaring costs nothing; a late declaration costs hours.

## Roles

- **Incident commander (IC):** owns the incident, not the keyboard. Decides, delegates, keeps the timeline.
  The first responder is IC until they hand it over explicitly ("I'm handing IC to Rahim").
- **Operations lead:** the person changing the system. One at a time — two people restarting things is a second incident.
- **Communications:** status page and customer support (SEV1/2); updates on a fixed schedule even when there is nothing new.
- **Scribe:** timestamps of what was seen, decided and done — in the incident channel, which becomes the postmortem timeline.

## The first 15 minutes

1. **Acknowledge** the page; open an incident channel `#inc-YYYYMMDD-short-name`; state severity and IC.
2. **Assess impact from the SLO**, not from the cause: which journey, how many customers (`npm run slo:budget`, the SLO dashboard).
3. **Mitigate before diagnosing.** Roll back the last deploy, restart or scale the stuck worker, fail over,
   turn off a feature flag. The root cause can wait; customers cannot.
4. **Do not destroy evidence or work:** never purge a queue (every message is an order), never delete outbox
   rows, never `TRUNCATE` to "unstick" something. Copy logs before restarting if they are only local.
5. **Communicate:** first update within 15 min (SEV1) / 30 min (SEV2): what is affected, what we do, next update time.

## Closing

The incident ends when the SLI is back to normal and no mitigation needs watching. Then: confirm the customer
effect from data (orders, payments), not from dashboards; open the postmortem within 2 working days.

## Postmortems

Required for every SEV1/SEV2, every incident that spent > 20 % of a budget, and every data or money error.

**Blameless:** we ask *what in the system allowed this*, never *who*. "The engineer ran the wrong command" is
a question about why the command was that easy to run. People who are blamed stop reporting.

Template (`docs/postmortems/YYYY-MM-DD-name.md`):

```
# <title>
Status · Severity · Duration (detected → mitigated → resolved) · Authors · Reviewed by
## Summary            three sentences: what customers saw, how long, why
## Impact             numbers from data: orders affected, € delayed/refunded, budget spent per SLO
## Timeline           UTC, from the incident channel: first bad event, detection, each decision, mitigation, resolution
## Detection          which alert, how long after the start, what did NOT alert and should have
## Root cause and trigger   the trigger (what happened) and the conditions that made it hurt (why it was not absorbed)
## What went well / what went badly / where we got lucky
## Action items       | # | action | type (prevent/detect/mitigate) | owner | due | ticket |
```

Action items are specific and owned ("add QueueWithoutConsumers alert — checkout — 2026-10-20"), never
"be more careful". They are tracked like features and reviewed monthly; an open action item older than its due
date is itself raised in the reliability review.
