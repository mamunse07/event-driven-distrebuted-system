# ADR-032: Feature flags — OpenFeature API, flags as files in Git, typed and expiring

- **Status:** Accepted — Part 35
- **Deciders:** platform, service teams
- **Related:** ADR-028 (ConfigMaps), ADR-031 (delivery pipeline), `packages/feature-flags`, `tools/check-flags.js`

## Context

Deploying and releasing are different events. A canary (ADR-031) limits a bad BUILD to a share of the pods; it
cannot limit a new BEHAVIOUR to some customers, turn it off in seconds without a deployment, or keep unfinished
code dark on `main`. ShopFlow's first case: make `expectedTotalAmount` mandatory on order creation — a rule
that breaks clients that do not send it yet, so it must reach customers gradually.

## Decision

1. **The OpenFeature API** (`@openfeature/server-sdk`) in services, through `@shopflow/feature-flags`. Code
   asks `getBooleanValue(flag, default, { targetingKey: customerId })`; WHERE flags come from is a provider.
2. **Provider: a JSON file in Git**, delivered as the ConfigMap `feature-flags` (no hash suffix), mounted as a
   directory and re-read every 10 s: a flag change is a reviewed PR and a `kubectl apply`, not a rollout.
   Each overlay has its own file (staging 100 %, production 10 % + named staff accounts).
3. **Evaluation:** `state: DISABLED` = default variant (kill switch); `allow` lists = explicit targeting;
   `rollout.percentage` = stable buckets, sha256(flag:customer) → the same answer on every pod, and raising the
   percentage keeps everyone who already had it. A missing or broken file never removes a working
   configuration; a missing flag or provider answers the **code default, which must be the old behaviour**.
4. **Every flag has an owner, a type and — if temporary — an expiry**, checked in CI (`npm run check:flags`):
   release and experiment flags expire within 120 days and FAIL the build once expired (delete the old path,
   then the flag); ops (kill switch) and permission flags may live long. An overlay cannot define a flag the
   base does not know.
5. **Observable:** `feature_flag_evaluations_total{flag, variant, reason}` — which share really gets what.
6. **Not flags:** secrets, per-environment configuration (ConfigMaps), authorization decisions (tokens/scopes,
   ADR-019), and anything that changes a database schema (migrations, ADR-024).

## Alternatives considered

- **A flag service (Unleash, flagd with a UI, LaunchDarkly, AWS AppConfig):** live UI, audit log, segments,
  experiments. Another system to run or pay for; with one flag today, Git review is the audit log. The
  OpenFeature API makes the switch a provider change, not a code change.
- **Environment variables:** need a rollout to change, no percentage, no per-customer answer.
- **Flags in the database:** an admin UI to build, and every check becomes a query or a cache.

## Consequences

- ✅ The lab and tests: a customer in the 20 % bucket is refused without `expectedTotalAmount`, others are not;
  a changed file is picked up without a restart; a truncated file is ignored.
- ❌ A ConfigMap update reaches pods after the kubelet sync (up to ~1 minute) — not a sub-second kill switch.
- ❌ Two code paths exist until the flag is removed; tests cover both while it lives.

## Revisit when

- More than ~15 live flags, or product managers need to change flags themselves → flagd or a managed service
  behind the same OpenFeature provider interface.
- A/B experiments with statistics → an experimentation platform, not this provider.
