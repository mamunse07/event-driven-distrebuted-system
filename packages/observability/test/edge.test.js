import { describe, it, expect, afterAll } from 'vitest';
import { trace, context, propagation } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { startTracing } from '../src/index.js';

// Part 29.5: at the edge, a client's traceparent must not become our trace (or force our sampling).
const tracing = startTracing({ serviceName: 'api-gateway', exporter: new InMemorySpanExporter(), sampleRatio: 0.0001, trustIncomingContext: false });
afterAll(async () => { await tracing.shutdown(); });

describe('Part 29.5 edge: inject-only trace context', () => {
  it('ignores an incoming traceparent, but still injects our own into calls to the services', async () => {
    const incoming = propagation.extract(context.active(), { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' });
    expect(trace.getSpanContext(incoming)).toBeUndefined();
    const span = trace.getTracer('t').startSpan('edge', {}, incoming);
    expect(span.spanContext().traceId).not.toBe('0af7651916cd43dd8448eb211c80319c');
    const carrier = {};
    propagation.inject(trace.setSpan(context.active(), span), carrier);
    expect(carrier.traceparent).toContain(span.spanContext().traceId);
    span.end();
  });
});
