import { describe, it, expect, afterAll } from 'vitest';
import { trace, context, propagation } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { startTracing, stampTraceparent } from '../src/index.js';

// Part 29.7: parent-based sampling — a root decision travels with the trace.
const exporter = new InMemorySpanExporter();
const tracing = startTracing({ serviceName: 'sampling-test', exporter, sampleRatio: 0 });
afterAll(async () => { await tracing.shutdown(); });

describe('Part 29.7 parent-based sampling (root ratio 0)', () => {
  it('a root span is not sampled, and the outbox writes no traceparent for it', async () => {
    let env;
    await trace.getTracer('t').startActiveSpan('root', async (span) => {
      expect(span.isRecording()).toBe(false);
      env = stampTraceparent({ messageId: 'm' }, { system: 'kafka', destination: 'x' });
      span.end();
    });
    expect(env.traceparent).toBeUndefined();
  });

  it('a request that ARRIVES sampled (traceparent …-01) is traced here too, whatever the local ratio', async () => {
    const parent = propagation.extract(context.active(), { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' });
    const span = trace.getTracer('t').startSpan('child', {}, parent);
    expect(span.isRecording()).toBe(true);
    expect(span.spanContext().traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    span.end();
  });
});
