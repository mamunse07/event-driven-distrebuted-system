# ShopFlow service image (Part 31.1) — ONE Dockerfile for every service in the monorepo:
#   docker build --build-arg SERVICE=order-service -t shopflow/order-service:0.30.0 .
# The same image runs the API (default) or the worker:   docker run … shopflow/order-service src/worker.js
#
# Stages:  deps  → production node_modules for ONE workspace (cached while package*.json do not change)
#          runtime → node + those node_modules + the service's and the shared packages' source, as user `node`
ARG BUILD_IMAGE=node:24-bookworm-slim
ARG RUNTIME_IMAGE=node:24-bookworm-slim

# ---------------------------------------------------------------- deps
FROM ${BUILD_IMAGE} AS deps
ARG SERVICE
WORKDIR /app
# Only the manifests: this layer — and the slow `npm ci` below — is rebuilt only when a dependency changes.
# --parents keeps the paths (services/x/package.json); npm ci needs every workspace the lockfile names.
COPY --parents package.json package-lock.json packages/*/package.json services/*/package.json ./
RUN --mount=type=cache,target=/root/.npm \
    test -n "${SERVICE}" && test -f "services/${SERVICE}/package.json" \
 && npm ci --omit=dev --workspace="services/${SERVICE}" --no-audit --no-fund \
 && for l in node_modules/@shopflow/*; do case "$(readlink "$l")" in ../../services/*) rm "$l";; esac; done
# ↑ npm links every workspace; the links to services/* would dangle in the runtime image (only ONE service is copied)

# ---------------------------------------------------------------- runtime
FROM ${RUNTIME_IMAGE} AS runtime
ARG SERVICE
ARG VERSION=0.0.0-dev
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="shopflow/${SERVICE}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.source="https://github.com/shopflow/shopflow"
ENV NODE_ENV=production \
    SERVICE_NAME=${SERVICE} \
    SERVICE_VERSION=${VERSION}
WORKDIR /app
# Code and dependencies belong to root and are read-only for the process: a compromised process cannot
# rewrite its own code. The service writes nothing to disk (logs → stdout).
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package.json ./
COPY packages/ ./packages/
COPY services/${SERVICE}/ ./services/${SERVICE}/
WORKDIR /app/services/${SERVICE}
USER node
# A health check without curl: Node's fetch (packages/service-kit/bin/healthcheck.js)
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "/app/packages/service-kit/bin/healthcheck.js"]
# Exec form: node is PID 1 and receives SIGTERM itself (31.6). The role is the argument.
ENTRYPOINT ["node", "--import", "@shopflow/observability/register"]
CMD ["src/api.js"]
