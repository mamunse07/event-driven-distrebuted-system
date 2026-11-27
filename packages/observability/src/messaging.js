import {
  trace, context, propagation, SpanKind, SpanStatusCode, ROOT_CONTEXT,
} from '@opentelemetry/api';
import { counter, histogram, LATENCY_BUCKETS } from './metrics.js';

/**
 * Trace context THROUGH the outbox and the brokers (Part 29.6).
 *
 * A message is not sent where it is created: it is written to the outbox inside the business transaction and
 * published later, by another process (the worker). If we only propagated at publish time, the consumer's
 * span would hang under the publisher's batch — and the checkout's trace would end at the outbox.
 * So the context is captured when the message is CREATED (a short PRODUCER span "create <destination>") and
 * travels inside the envelope (`traceparent`, a field the envelope schema has had since Part 8). The consumer
 * continues THAT trace. The publisher's own batch span links to every message it sent.
 *
 * Without a registered OpenTelemetry SDK every call here is a no-op (the API's default provider).
 */
const tracer = () => trace.getTracer('shopflow.messaging');
const idOf = (e) => e?.eventId ?? e?.messageId;
const typeOf = (e) => e?.eventType ?? e?.messageType;

/** Outbox writer: returns the envelope with a `traceparent` of a fresh "create" span (unchanged if not tracing). */
export function stampTraceparent(envelope, { system, destination }) {
  if (!envelope || envelope.traceparent) return envelope;
  if (!trace.getSpan(context.active())?.isRecording()) return envelope;   // not sampled → nothing to continue
  const span = tracer().startSpan(`create ${destination}`, {
    kind: SpanKind.PRODUCER,
    attributes: {
      'messaging.system': system, 'messaging.operation.type': 'create', 'messaging.destination.name': destination,
      'messaging.message.id': idOf(envelope), 'shopflow.message.type': typeOf(envelope),
    },
  });
  const carrier = {};
  propagation.inject(trace.setSpan(context.active(), span), carrier);
  span.end();
  return carrier.traceparent ? { ...envelope, traceparent: carrier.traceparent } : envelope;
}

/** Span context of a stored envelope, for links (the publisher's batch span). */
export function linkOf(envelope) {
  if (!envelope?.traceparent) return null;
  const sc = trace.getSpanContext(propagation.extract(ROOT_CONTEXT, { traceparent: envelope.traceparent }));
  return sc ? { context: sc } : null;
}

/** Publisher: one span per batch, linked to the messages' own traces. */
export async function withPublishSpan({ service, count, envelopes }, fn) {
  const links = envelopes.map(linkOf).filter(Boolean).slice(0, 128);
  return tracer().startActiveSpan('publish outbox', {
    kind: SpanKind.PRODUCER, links, root: true,
    attributes: { 'messaging.operation.type': 'send', 'messaging.batch.message_count': count, 'shopflow.outbox.service': service },
  }, async (span) => {
    try { return await fn(); } catch (err) {
      span.recordException(err); span.setStatus({ code: SpanStatusCode.ERROR, message: err.message }); throw err;
    } finally { span.end(); }
  });
}

const consumed = () => counter({
  name: 'messaging_process_messages_total', help: 'Messages handled by a consumer, by outcome',
  labelNames: ['system', 'destination', 'outcome'],
});
const processDuration = () => histogram({
  name: 'messaging_process_duration_seconds', help: 'Handler duration per message (including retries in place)',
  labelNames: ['system', 'destination'], buckets: LATENCY_BUCKETS,
});

/**
 * Consumer: run `fn` inside a CONSUMER span that continues the envelope's trace, and count the outcome.
 * `outcomeOf(err)` lets the caller distinguish retry / dead-letter; default 'error'.
 */
export async function withConsumerSpan(envelope, { system, destination }, fn, { outcomeOf } = {}) {
  const parent = envelope?.traceparent
    ? propagation.extract(ROOT_CONTEXT, { traceparent: envelope.traceparent })
    : ROOT_CONTEXT;
  const end = processDuration().startTimer({ system, destination });
  return tracer().startActiveSpan(`process ${destination}`, {
    kind: SpanKind.CONSUMER,
    attributes: {
      'messaging.system': system, 'messaging.operation.type': 'process', 'messaging.destination.name': destination,
      'messaging.message.id': idOf(envelope), 'shopflow.message.type': typeOf(envelope),
    },
  }, parent, async (span) => {
    try {
      const r = await fn();
      consumed().inc({ system, destination, outcome: 'ok' });
      return r;
    } catch (err) {
      consumed().inc({ system, destination, outcome: outcomeOf?.(err) ?? 'error' });
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      end();
      span.end();
    }
  });
}
