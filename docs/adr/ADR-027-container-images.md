# ADR-027: Container images — one multi-stage Dockerfile, non-root, node as PID 1, secrets as files

- **Status:** Accepted — Part 31
- **Deciders:** platform, all service teams
- **Related:** ADR-020 (security baseline), ADR-021 (resilience: lifecycle), ADR-024 (migrations as jobs),
  `docs/architecture/containers.md`, `labs/part-31/`

## Context

Until Part 30 the services ran as host processes (`npm run start:*`); compose ran only the data stores. Part 32
(Kubernetes) needs images. The monorepo has nine services sharing seven workspace packages, two native modules
(`@confluentinc/kafka-javascript`, `argon2`) and secrets that so far came from environment variables. The
lab compared the Dockerfile most tutorials start with against the one below.

## Decision

1. **One Dockerfile at the repository root**, `SERVICE` build argument, two stages: `deps`
   (`npm ci --omit=dev --workspace=services/<svc>` from the manifests only) and `runtime`.
2. **Base image `node:24-bookworm-slim`, pinned by digest** in CI (Part 35). Not Alpine (musl libc: Node.js
   builds for musl are an "experimental" support tier, and every native module needs a musl build — risk for
   a few tens of MB), not distroless yet (no shell for `docker exec` while we learn to
   operate containers; revisit when debugging moves to ephemeral debug containers).
3. **Non-root (`node`), code owned by root, read-only root filesystem, no capabilities.**
4. **Exec-form `ENTRYPOINT ["node", "--import", "@shopflow/observability/register"]`**: node is PID 1 and
   receives SIGTERM; no `npm start`, no shell form, no init process. The role (`src/api.js`,
   `src/worker.js`, migration) is the argument.
5. **Grace period 30 s** everywhere (> `SHUTDOWN_TIMEOUT_MS` 25 s); readiness answers 503 from the first SIGTERM.
6. **Secrets as files** (`NAME_FILE`, `withFileSecrets`), never `ENV`/`ARG`/`COPY`; build-time credentials only
   via `RUN --mount=type=secret`.
7. **`HEALTHCHECK` = readiness**, with a Node script (no curl). Kubernetes probes replace it (Part 32).
8. **Resource limits on every container**; Node's heap sized by Node 24 from the cgroup limit (no
   `--max-old-space-size` unless measured).
9. **Compose for local full-stack runs only** (`compose.app.yaml`); production orchestration is Kubernetes (ADR-007, Part 32).

## Alternatives considered

- **One Dockerfile per service:** nine near-identical files drifting apart. A per-service file only if one
  service needs system packages the others must not carry.
- **Copy the whole repository and `npm ci` everything:** simple, but every image carries every service's
  dependencies and code; the lab's naive image was 146 MB compressed vs 98 MB, with tests, devDependencies,
  a `.env` and a Kafka client built for the wrong Node ABI.
- **Bundling (esbuild) into one file:** smallest image, but native modules, `--import` hooks and
  OpenTelemetry's module patching need `node_modules`; the gain is not worth losing auto-instrumentation.
- **tini (`--init`):** needed for processes that ignore SIGTERM as PID 1; ours handle it. The lab showed tini
  alone makes the stop fast but not graceful (request cut at 0.5 s).

## Consequences

- Images rebuild in ~3 s after a code change; ~6 s after a dependency change (npm cache mount); ~16 s cold.
- The images carry every shared package's source (a few hundred KB) even if a service does not import it.
- `docker stop` with Docker's default 10 s kills requests longer than ~8 s; every orchestrator config must set
  the grace period (compose `stop_grace_period`, Kubernetes `terminationGracePeriodSeconds`).
- A CPU limit adds tail latency under bursts (throttling); limits are set from measurements, reviewed in Part 32.
- Order-service in `NODE_ENV=production` refuses to start without a service identity (Part 23.5): compose
  needs `order_service_client_secret`, issued by auth-service on first start.

## Revisit when (Part 41)

- Debugging moves to ephemeral debug containers → distroless (decision 2).
- One service needs system packages the others must not carry → its own Dockerfile.
- An image grows above 300 MB or its CI build above 5 minutes.
