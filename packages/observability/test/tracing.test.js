import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Writable } from 'node:stream';
import { trace, SpanKind } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { startTracing, stampTraceparent, withConsumerSpan, withPublishSpan, registry } from '../src/index.js';
import { createLogger } from '../../service-kit/src/logger.js';

// Part 29.5/29.6: one trace from the request that WRITES a message, through the outbox, to the consumer.
const exporter = new InMemorySpanExporter();
let tracing;
beforeAll(() => { tracing = startTracing({ serviceName: 'test', exporter }); });
afterAll(async () => { await tracing.shutdown(); });
const flush = () => tracing.provider.forceFlush();
const spans = () => exporter.getFinishedSpans();
const byName = (n) => spans().find((s) => s.name === n);

describe('Part 29.6 trace context through the outbox', () => {
  it('create span at write time → the consumer continues the SAME trace; the publisher batch links to it', async () => {
    const tracer = trace.getTracer('test');
    let envelope;
    await tracer.startActiveSpan('POST /orders', async (span) => {
      envelope = stampTraceparent({ messageId: 'm1', messageType: 'ReserveInventory' }, { system: 'rabbitmq', destination: 'inventory.commands' });
      span.end();
    });
    expect(envelope.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    // later, in the worker (no active context): publish, then — in another service — consume
    await withPublishSpan({ service: 'order-service', count: 1, envelopes: [envelope] }, async () => {});
    await withConsumerSpan(envelope, { system: 'rabbitmq', destination: 'inventory.commands' }, async () => {
      await tracer.startActiveSpan('pg.query:UPDATE stock', (s) => s.end());
    });
    await flush();
    const request = byName('POST /orders');
    const create = byName('create inventory.commands');
    const consume = byName('process inventory.commands');
    const publish = byName('publish outbox');
    expect(create.spanContext().traceId).toBe(request.spanContext().traceId);
    expect(create.kind).toBe(SpanKind.PRODUCER);
    expect(consume.spanContext().traceId).toBe(request.spanContext().traceId);       // one checkout, one trace
    expect(consume.parentSpanContext.spanId).toBe(create.spanContext().spanId);
    expect(byName('pg.query:UPDATE stock').parentSpanContext.spanId).toBe(consume.spanContext().spanId);
    expect(publish.spanContext().traceId).not.toBe(request.spanContext().traceId);   // its own trace…
    expect(publish.links[0].context.spanId).toBe(create.spanContext().spanId);        // …linked to the message
  });

  it('a failing handler marks the span as error and counts the outcome', async () => {
    await expect(withConsumerSpan({ eventId: 'e1', eventType: 'X' }, { system: 'kafka', destination: 't' }, async () => { throw new Error('boom'); }))
      .rejects.toThrow('boom');
    await flush();
    expect(byName('process t').status.code).toBe(2);
    expect(await registry.getSingleMetric('messaging_process_messages_total').get())
      .toMatchObject({ values: expect.arrayContaining([expect.objectContaining({ labels: { system: 'kafka', destination: 't', outcome: 'error' }, value: 1 })]) });
  });

  it('log lines written inside a span carry trace_id and span_id', async () => {
    const lines = [];
    const sink = new Writable({ write(chunk, _e, cb) { lines.push(JSON.parse(chunk)); cb(); } });
    const logger = createLogger({ service: 't', level: 'info', environment: 'test', destination: sink });
    logger.info('outside');
    await trace.getTracer('test').startActiveSpan('work', async (span) => { logger.info('inside'); span.end(); });
    await flush();
    expect(lines[0].trace_id).toBeUndefined();
    expect(lines[1].trace_id).toBe(byName('work').spanContext().traceId);
    expect(lines[1].span_id).toBe(byName('work').spanContext().spanId);
  });
});
