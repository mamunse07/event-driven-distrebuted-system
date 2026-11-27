# Delivery: CI/CD, releases, flags (Part 35)

Decisions: ADR-031 (pipeline), ADR-032 (feature flags). Workflows: `.github/workflows/`. Labs: `labs/part-35/`.

## From a commit to production

```
PR ─▶ ci.yml: changes ─┬─ checks (lint, scans, contracts, SLO rules, flags, manifests, actionlint, npm audit)
                       ├─ test (affected workspaces; postgres, redis, rabbitmq, mongo, kafka-test-cluster)
                       ├─ terraform (if infrastructure/terraform changed: check.sh)
                       └─ images (matrix: affected services) build + Trivy scan        — nothing is pushed
merge ─▶ ci.yml on main: the same, everything tested, then
         images: push to ECR (OIDC) → sign by digest (cosign keyless) → build record
         release: release.json = previous release + rebuilt images → GitHub release release-<sha7>
         └─▶ deploy.yml: staging ──▶ [approval] ──▶ production
               deploy-environment.yml: verify signatures → promote (digests) → migrations → [canary] →
               roll out → smoke → record release on the namespace; failure → previous release redeployed
infrastructure.yml: PR → tofu plan (both envs, summary) · main → plan → [approval] → apply saved plan
                    (staging, then production) · daily → plan -refresh-only (drift = failed run)
```

## Repository settings the workflows assume

| Setting | Where | Value |
|---|---|---|
| `ECR_REGISTRY`, `AWS_CI_ROLE_ARN` | repository variables | shared account (Part 34); role trusts `repo:<org>/shopflow:ref:refs/heads/main` |
| environments `staging`, `production` | environments | `AWS_DEPLOY_ROLE_ARN` (Part 34 deploy access entry), `EKS_CLUSTER`, `PUBLIC_BASE_URL`, `PROMETHEUS_URL`; production: required reviewers, branch `main` only |
| environments `<env>-plan`, `<env>-infra` | environments | `TOFU_PLAN_ROLE_ARN` (read-only), `TOFU_APPLY_ROLE_ARN`; `-infra`: required reviewers |
| branch protection on `main` | rulesets | PR required; checks `checks`, `test`, `images` required; no force push |
| Dependabot / Renovate | config | updates the pinned action SHAs and tool versions as PRs |

## Tools

| Tool | Does | Tested |
|---|---|---|
| `tools/affected.js` | changed files → affected services/packages (workspace graph) | `tools/test/affected.test.js` |
| `tools/release-manifest.js` | build records + previous release → release.json | `tools/test/release.test.js` |
| `tools/promote.js` | pin an overlay to a release; `--check`; `--same a b` | idem (on the real overlays) |
| `tools/canary.js` | which Deployments get a canary; render `<name>-canary` | `tools/test/canary-analysis.test.js` |
| `tools/canary-analysis.js` | Prometheus → pass / fail / inconclusive | idem + `labs/part-35/canary-lab.js` |
| `tools/check-flags.js` | flags files valid, owned, typed, not expired | `tools/test/release.test.js` |
| `tools/ci/install-tools.sh` | promtool, kustomize, actionlint, pinned by sha256 | used by `checks` |
| `tools/ci/deploy.sh`, `smoke.sh` | one release → one environment | shellcheck; not run against a cluster here |

## Canary thresholds (production)

| | Value | Why |
|---|---|---|
| window / checks | 5 min, 5 checks 1 min apart | one bad minute is enough to stop; five good ones to go on |
| min canary requests | 200 per window | below that no verdict (inconclusive = no promotion) |
| error ratio | canary − stable > 1 point **and** z > 2.33 | a few unlucky 500s on a small sample do not fail it |
| p99 | > stable × 1.25 **and** > +25 ms | ratio alone fails on 6 ms vs 12 ms; difference alone on a slow day |

## Feature flags

`infrastructure/k8s/base/flags/feature-flags.json` (all 0 %), overlays replace it (staging 100 %, production
10 % + staff). Change a percentage: PR → merge → the deploy workflow applies the overlay (or
`kubectl apply -k`), pods re-read the file within ~1 min + 10 s. Kill switch: `"state": "DISABLED"`.

| Flag | Type | Owner | Expires | Effect |
|---|---|---|---|---|
| `checkout.require-expected-total` | release | checkout | 2027-02-28 | order creation without `expectedTotalAmount` → 422 `EXPECTED_TOTAL_REQUIRED` |

## API contracts (Part 36)

`checks` runs `tools/api-diff.js` against the PR's base: a breaking change to `docs/api/*.openapi.yaml`, a missing
minor bump or a passed sunset fails the build (`docs/architecture/api.md`). Order of releases for a new request
feature: server release complete in production → THEN clients use it (old pods ignore unknown query parameters).
Pending config switch: `CURSOR_FORMAT=v1` (order, product, search) once no release older than Part 36 is a
rollback target.

## Rollback

`deploy.yml` with an older `release-<sha7>`: the same verification, promotion and rollout. Images of old
releases stay in ECR (lifecycle keeps the last 50 per repository, Part 34). Schema changes are forward-only:
the older code must run on the newer schema (expand-and-contract, ADR-024) — a release that cannot be rolled
back this way says so in its PR, and is released behind a flag instead.
