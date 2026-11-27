/**
 * Process bootstrap (Part 29): `node --import @shopflow/observability/register src/api.js`
 *
 * Loaded BEFORE the application, so that OpenTelemetry can hook `pg`, `http` and `express` as they are imported
 * (ESM needs a loader hook for that: import-in-the-middle, registered below). Configured by environment only:
 *   OTEL_SERVICE_NAME (else SERVICE_NAME), OTEL_EXPORTER_OTLP_ENDPOINT (no endpoint → no tracing),
 *   OTEL_TRACES_SAMPLER_ARG (root sampling ratio, default 1), SERVICE_VERSION (else npm_package_version),
 *   METRICS_PORT (no port → no metrics server; the metrics are still collected),
 *   OTEL_TRUST_INCOMING_TRACEPARENT=false at the edge (api-gateway): internet clients do not choose our traces.
 */
import { register } from 'node:module';
import { startTracing } from './tracing.js';
import { initProcessMetrics, startMetricsServer } from './metrics.js';

const env = process.env;
const service = env.OTEL_SERVICE_NAME ?? env.SERVICE_NAME ?? 'unknown-service';
const version = env.SERVICE_VERSION ?? env.npm_package_version ?? 'dev';

initProcessMetrics({ service, version });
if (env.METRICS_PORT) startMetricsServer({ port: Number(env.METRICS_PORT) });

if (env.OTEL_EXPORTER_OTLP_ENDPOINT && env.OTEL_SDK_DISABLED !== 'true') {
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  const tracing = startTracing({
    serviceName: service,
    serviceVersion: version,
    environment: env.NODE_ENV ?? 'development',
    endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    sampleRatio: Number(env.OTEL_TRACES_SAMPLER_ARG ?? 1),
    trustIncomingContext: env.OTEL_TRUST_INCOMING_TRACEPARENT !== 'false',
  });
  // flush buffered spans on a normal shutdown (the service's lifecycle exits the process after draining)
  process.once('beforeExit', () => { tracing.shutdown().catch(() => {}); });
  globalThis.__shopflowTracing = tracing;
}
