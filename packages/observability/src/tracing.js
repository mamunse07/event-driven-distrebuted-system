import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, AlwaysOnSampler,
} from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { counter } from './metrics.js';

/*
 * Part 29.7 lab: the SDK drops spans SILENTLY when its queue is full (default: 2 048 spans, batches of 512,
 * every 5 s). These two counters make the loss visible: ended − exported = dropped (or failed).
 */
const ended = () => counter({ name: 'tracing_spans_ended_total', help: 'Sampled spans ended in this process' });
const exported = () => counter({ name: 'tracing_spans_exported_total', help: 'Spans handed to the exporter, by result', labelNames: ['result'] });
const countingProcessor = {
  onStart() {}, onEnd() { ended().inc(); }, forceFlush: async () => {}, shutdown: async () => {},
};
function countingExporter(inner) {
  return {
    export(spans, done) {
      inner.export(spans, (r) => { exported().inc({ result: r.code === 0 ? 'ok' : 'failed' }, spans.length); done(r); });
    },
    shutdown: () => inner.shutdown(),
    forceFlush: () => inner.forceFlush?.(),
  };
}
const envNumber = (name, fallback) => (process.env[name] ? Number(process.env[name]) : fallback);

const NOISE = /^\/(health\/|metrics)/;

/**
 * For the EDGE (api-gateway): never continue a trace context that came from the internet. A client that sends
 * `traceparent: …-01` would otherwise decide what we sample (cost) and could plant trace ids in our backend.
 * Outgoing requests still carry OUR context (inject works); incoming context is ignored (extract does nothing).
 */
class InjectOnlyPropagator extends W3CTraceContextPropagator {
  extract(ctx) { return ctx; }
}

/**
 * Tracing for one process (Part 29.5). OpenTelemetry SDK, W3C trace context, OTLP/HTTP export.
 *
 * - Sampling (29.7): PARENT-BASED. A request that arrives with a sampled `traceparent` is traced, whatever
 *   this process's ratio says; only ROOT spans (no parent: the gateway, a timer) roll the dice. So one
 *   checkout is traced in every service, or in none — never half a trace.
 * - Auto-instrumented: incoming/outgoing HTTP (node:http AND fetch/undici), Express route handlers, `pg` queries
 *   (statement text, never parameter values).
 *   Messaging is traced by @shopflow/messaging itself (through the outbox, Part 29.6).
 * - Probes and /metrics are not traced: every few seconds, per pod, they would be most of the spans.
 *
 * @param {object} o
 * @param {string} o.serviceName
 * @param {string} [o.serviceVersion]
 * @param {string} [o.endpoint]       OTLP/HTTP base, e.g. http://otel-collector:4318
 * @param {number} [o.sampleRatio]    0…1 for root spans
 * @param {boolean} [o.trustIncomingContext]  false at the edge (see InjectOnlyPropagator)
 * @param {import('@opentelemetry/sdk-trace-base').SpanExporter} [o.exporter]  tests: an in-memory exporter
 */
export function startTracing({ serviceName, serviceVersion = 'dev', environment = 'development', endpoint, sampleRatio = 1, exporter, trustIncomingContext = true }) {
  const root = sampleRatio >= 1 ? new AlwaysOnSampler() : new TraceIdRatioBasedSampler(sampleRatio);
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      'service.name': serviceName,
      'service.version': serviceVersion,
      'deployment.environment.name': environment,
    }),
    sampler: new ParentBasedSampler({ root }),
    spanProcessors: [
      countingProcessor,
      new BatchSpanProcessor(countingExporter(exporter ?? new OTLPTraceExporter({ url: `${endpoint}/v1/traces` })), {
        // standard OTel variables; our defaults are sized for ~2 000 spans/s per process (lab: ~18 spans per checkout)
        maxQueueSize: envNumber('OTEL_BSP_MAX_QUEUE_SIZE', 8_192),
        maxExportBatchSize: envNumber('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', 1_024),
        scheduledDelayMillis: envNumber('OTEL_BSP_SCHEDULE_DELAY', 500),
      }),
    ],
  });
  // global provider + AsyncLocalStorage context + W3C propagator (inject-only at the edge)
  provider.register(trustIncomingContext ? undefined : { propagator: new InjectOnlyPropagator() });
  const unregister = registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => NOISE.test(req.url ?? ''),
        ignoreOutgoingRequestHook: (opts) => String(opts.path ?? '').startsWith('/v1/traces'),
      }),
      // route handlers only: a span per middleware (helmet, json, auth, …) is ~10 spans per request of noise
      new ExpressInstrumentation({ ignoreLayersType: ['middleware'] }),
      new PgInstrumentation({ requireParentSpan: true }),     // no orphan spans for pool housekeeping
      // global fetch() is undici, NOT node:http: without this the order → product price call (Part 7) is invisible
      new UndiciInstrumentation({ ignoreRequestHook: (req) => req.path.startsWith('/v1/traces') }),
    ],
  });
  return {
    provider,
    async shutdown() { unregister(); await provider.shutdown(); },
  };
}
