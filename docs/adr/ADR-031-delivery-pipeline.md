# ADR-031: Delivery pipeline — affected builds, one image promoted by digest, signed, canary-analysed

- **Status:** Accepted — Part 35
- **Deciders:** platform, all service teams, security
- **Related:** ADR-024 (forward-only migrations), ADR-026 (SLOs), ADR-027 (images), ADR-028 (manifests,
  canary by pod count), ADR-030 (infrastructure as code), ADR-032 (feature flags),
  `docs/architecture/delivery.md`, `.github/workflows/`, `labs/part-35/`

## Context

Nine services and eight shared packages in one repository; two environments on EKS (Part 34); a platform team
of two. Until now every check existed but ran by hand, images were tagged by hand (`0.32.0`), and the canary of
Part 32.8 was a person watching a dashboard. Part 34 listed what must not be skipped before production.

## Decision

1. **GitHub Actions**, three workflows: `ci.yml` (every PR and push to main), `deploy.yml` →
   `deploy-environment.yml` (staging, then production), `infrastructure.yml` (Terraform: plan on PR, apply the
   saved plan after approval, daily drift check). Trunk-based: short-lived branches, PRs into `main`.
2. **Only what a change affects** (`tools/affected.js`): the workspace graph from the package.json files; a
   package change reaches every workspace that depends on it, transitively; the lockfile, the Dockerfile and
   the workflows rebuild everything; docs and labs build nothing. PRs test the affected workspaces; `main` runs
   everything.
3. **Gates before an image exists:** security lint + secret scan, migration lint, architecture rules, contract
   lock, SLO rules, flag check, manifest render, `actionlint`, `npm audit --audit-level=high`, the tests, the
   Terraform checks.
4. **One image per service per commit**, built once, never rebuilt for another environment. Tag
   `<version>-<sha7>` for people; **digest** for machines. ECR tags are immutable (Part 34).
5. **Supply chain:** actions pinned to commit SHAs; tools pinned by version **and** sha256
   (`tools/ci/install-tools.sh`); OIDC to AWS (no stored keys); images scanned (Trivy, fixable HIGH/CRITICAL
   fail), with SLSA provenance and SBOM attestations, and **signed by digest** (cosign keyless: the identity is
   `ci.yml` on `main` of this repository). Deployment **verifies** every signature first.
6. **The release is a file:** `release.json` = every service's image by digest, cumulative (services not
   rebuilt keep the previous image), attached to a GitHub release `release-<sha7>`.
7. **Promotion:** `tools/promote.js` pins an overlay to the release's digests; staging first, then production
   behind a required approval; production gets exactly what staging ran (`--same`). Deployment = migrations
   (Jobs) → canary → full rollout → smoke test → record the release on the namespace.
8. **Canary (production):** for each API Deployment whose image changes, a one-replica `-canary`
   (`tools/canary.js`) beside the stable pods (pod label `track`), analysed by `tools/canary-analysis.js`:
   five checks one minute apart over a 5-minute window; fail on error ratio +1 point *and* z > 2.33, or p99
   above ×1.25 *and* +25 ms; fewer than 200 canary requests = inconclusive = no promotion. Workers roll out
   without a canary (no HTTP traffic to compare; their SLOs and alerts watch them).
9. **Rollback = deploy the previous release** (the same script, the same checks). Images stay in the registry;
   migrations are forward-only and expand-and-contract (ADR-024), so the previous code runs on the new schema.
   Blue/green stays the tool for changes that must flip at once (ADR-028).

## Alternatives considered

| | Chosen | Alternative | Why not now |
|---|---|---|---|
| Deploy model | push from the pipeline (kubectl) | GitOps (Argo CD / Flux pull from Git) | one cluster per environment, two people: a controller to run and upgrade; revisit with more clusters |
| Canary | own script + analysis tool, ~200 lines, tested | Argo Rollouts / Flagger | needs weight-aware routing (ingress or mesh, ADR-029) for small percentages; one more controller |
| Affected builds | `tools/affected.js` (workspace graph) | Nx, Turborepo | npm workspaces already describe the graph; no build cache to share yet |
| Image identity | digest in the manifests | `:latest` / moving tags | a tag can change under a running release (lab: a moved tag) |
| Signing | cosign keyless (OIDC) | long-lived signing keys | a key to store, rotate and lose |
| Release record | GitHub release + release.json | a Git "environments" repository | revisit together with GitOps |

## Consequences

- ✅ A one-service change builds one image; the release still names every image (lab: release 2 rebuilt only
  payment-service and kept eight digests from release 1).
- ✅ A tag pushed over an existing one does not change what is deployed, and has no valid signature (lab).
- ✅ The gates already found something: `npm audit` failed on three highs — body-parser 2.3.0
  (GHSA-27r3-jxmh-p828), undici 8.12.1 (eight advisories), zod 4.6.5 (GHSA-mrhx-c7xc-m3w5) — fixed by
  `npm audit fix` within the existing ranges; glob/minimatch (moderate, via node-pg-migrate, CLI only) stay,
  tracked.
- ❌ The canary compares pods, not users: a 1-of-4 pod canary takes ~25 % of the traffic of one service. Smaller
  shares need weighted routing (ADR-029 triggers).
- ❌ Histogram buckets limit latency resolution: with buckets at 10/25/50 ms, both tracks showed p99 24.7 ms;
  a regression smaller than one bucket is invisible to the analysis.
- ❌ `tools/kafka-test-cluster` has no committed `go.sum`; CI fetches with `-mod=mod` (verified against the
  checksum database) until it is committed.

## Revisit when

- More than ~3 clusters, or a second region (Part 37) → GitOps (Argo CD) + Argo Rollouts.
- Canary verdicts wrong more than once a quarter (false fail or a missed regression) → tune thresholds, more
  checks, or business metrics (checkout completion, Part 30) in the analysis.
- CI time on `main` > 20 minutes → remote build cache / test sharding.
