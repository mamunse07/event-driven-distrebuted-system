# ShopFlow — containers (Part 31)

ADR-027 records the decisions. Labs: `labs/part-31/` (image, compose, shutdown, limits).

## 1. One Dockerfile, one image per service

`Dockerfile` (repository root), `SERVICE` build argument:

```
docker build --build-arg SERVICE=order-service --build-arg VERSION=0.31.0 --build-arg GIT_SHA=$(git rev-parse --short HEAD) \
  -t shopflow/order-service:0.31.0 .
```

| Stage | Contents | Rebuilt when |
|---|---|---|
| `deps` | `npm ci --omit=dev --workspace=services/<svc>`: production dependencies of ONE service + the shared packages it links | a `package.json` or `package-lock.json` changes |
| `runtime` | `node:24-bookworm-slim` + those `node_modules` + `packages/` + `services/<svc>/` | any source change (seconds) |

- Runs as `node` (uid 1000). Code and dependencies are owned by root: the process cannot change them.
- `ENTRYPOINT ["node", "--import", "@shopflow/observability/register"]`, `CMD ["src/api.js"]`; a worker is the
  same image with `src/worker.js`, a migration job with `src/adapters/persistence/migrate.js`.
- No shell form, no `npm start` as PID 1 (31.6).
- `HEALTHCHECK` runs `packages/service-kit/bin/healthcheck.js` (no curl in the image) against
  `HEALTHCHECK_URL` or `http://127.0.0.1:$PORT/health/ready`.
- OCI labels: title, version, revision (git SHA), source. Tag = service version; never deploy `latest` (Part 35).
- `.dockerignore`: no `node_modules`, `.env*`, keys, tests, docs, labs, tools, infrastructure.
- Native modules (`@confluentinc/kafka-javascript`, `argon2`) are installed INSIDE the build for the image's
  Node ABI — never copied from a developer machine.
- Production base image: pin by digest (`node:24-bookworm-slim@sha256:…`), rebuilt weekly for OS patches (Part 35).

## 2. Configuration and secrets

| Kind | Delivered as | Example |
|---|---|---|
| Non-secret configuration | environment variable | `PORT`, `KAFKA_BROKERS`, `PRODUCT_SERVICE_URL`, `LOG_LEVEL` |
| Secret | file, path in `NAME_FILE` | `DATABASE_URL_FILE=/run/secrets/order_db_url`, `PAYMENT_TOKEN_KEY_FILE`, `SERVICE_CLIENT_SECRET_FILE` |

`withFileSecrets()` (`@shopflow/service-kit`) turns `NAME_FILE` into `NAME` before validation; every service's
`loadConfig` and migration entry point uses it. Setting both `NAME` and `NAME_FILE` is an error.

Never: secrets in the image (`COPY .env`, `ARG`/`ENV` with a secret — `docker history` shows build args),
secrets in the compose file, secrets in Git. Build-time credentials (a private registry token) use
`RUN --mount=type=secret`. Local development: `infrastructure/docker/dev-secrets.sh` writes local-only values to
`infrastructure/docker/secrets/` (git-ignored). Production: the secret store mounts the same file names (Part 34).

## 3. Runtime contract (every ShopFlow container)

| Setting | Value | Why |
|---|---|---|
| user | `node` (uid 1000), no capabilities, `no-new-privileges` | nothing needs root |
| root filesystem | read-only, `/tmp` tmpfs | logs go to stdout; nothing is written to disk |
| stop | SIGTERM → readiness 503 → drain → close server → close pools → exit 0 | `@shopflow/service-kit` lifecycle |
| grace period | 30 s (`stop_grace_period`, Kubernetes `terminationGracePeriodSeconds`) | > `SHUTDOWN_TIMEOUT_MS` (25 s); Docker's default 10 s cut a 12 s request in the lab |
| init | none — node is PID 1 and handles signals | `--init`/tini only for processes that do not |
| limits | API: 1 CPU, 512 MiB; worker: 0.5 CPU, 384 MiB (starting points) | Node 24 sizes its heap from the cgroup limit (≈ half; 259 MB at 512 MiB) |
| health | `HEALTHCHECK` = readiness; Docker never restarts an unhealthy container | Kubernetes probes replace it (Part 32) |
| logs | JSON on stdout; local rotation 3 × 10 MB | collected by Promtail/Alloy (Part 29) |

CPU limits throttle: at `--cpus 0.5` a service using 60 % of its quota saw p99 rise from 15 ms to 91 ms
(lab). Set the CPU limit from measured peak usage with headroom, or use requests without a hard limit (Part 32).

## 4. Compose (local)

- `infrastructure/docker/compose.yaml`: data stores (host-run services: `docker compose up -d`).
- `infrastructure/docker/compose.app.yaml`: every ShopFlow process as a container, migrations as one-shot
  jobs (`service_completed_successfully`), secrets as files. `docker compose -f compose.yaml -f compose.app.yaml up -d --build`.
- Networks: `default` (backend: services and data stores by name), `edge` (gateway's public side). Only the
  gateway publishes a port. Kafka has two advertised listeners: `localhost:9092` (host), `kafka:29092` (containers).
- Not covered by compose: high availability, rolling updates, autoscaling, secrets rotation → Kubernetes (Part 32).
- Prometheus in the compose `observability` profile still scrapes the host-run services; containers serve
  `:9464` (`METRICS_PORT`, added in Part 32 — before that they served no metrics) unpublished. Kubernetes:
  service discovery (`docs/architecture/kubernetes.md`).
