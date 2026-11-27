import { trace, context } from '@opentelemetry/api';

/**
 * trace_id / span_id of the active span, for log lines (Part 29.2): from a log line to its trace, and from a
 * trace to every log line of it (Loki: `| json | trace_id="…"`). Empty when nothing is being traced.
 */
export function currentTraceIds() {
  const sc = trace.getSpan(context.active())?.spanContext();
  if (!sc || !trace.isSpanContextValid(sc)) return {};
  return { trace_id: sc.traceId, span_id: sc.spanId, ...(sc.traceFlags & 1 ? {} : { trace_sampled: false }) };
}
