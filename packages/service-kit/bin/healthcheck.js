#!/usr/bin/env node
/**
 * Container health check (Part 31.4) — the image has no curl/wget, so Docker's HEALTHCHECK runs this.
 *   HEALTHCHECK_URL   default http://127.0.0.1:$PORT/health/ready   (workers set it to their WORKER_HEALTH_PORT)
 * Exit 0 = healthy, 1 = unhealthy. 2 s budget: a health check that hangs is itself a failure.
 * Readiness, not liveness: Docker uses it for `depends_on: service_healthy` and for humans (`docker ps`);
 * plain Docker never restarts an unhealthy container (Kubernetes probes do — Part 32).
 */
const url = process.env.HEALTHCHECK_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}/health/ready`;
try {
  const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
  process.exit(res.ok ? 0 : 1);
} catch {
  process.exit(1);
}
