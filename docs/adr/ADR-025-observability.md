# ADR-025: Observability — prom-client metrics, pino→Loki logs, OpenTelemetry traces through the outbox

- **Status:** Accepted — Part 29
- **Deciders:** platform, all service teams
- **Related:** ADR-017 (outbox), ADR-021 (resilience), ADR-023 (database), `docs/architecture/observability.md`,
  `docs/ops/runbooks.md`, `labs/part-29/`

## Context

Until Part 29 ShopFlow had structured logs (Part 5) and correlation ids (Part 22.4), the envelope had a
`traceparent` field since Part 8 that nobody filled, and operational state was in CLI tools (`npm run sagas`,
`outbox`, `kafka:lag`). Nothing aggregated, nothing alerted, and a checkout that crossed five processes and
six message hops could only be followed by grepping five log streams.

## Decision

1. **One bootstrap for every process:** `node --import @shopflow/observability/register …`, configured only by
   environment. Metrics are always collected; tracing only with an OTLP endpoint.
2. **Metrics: prom-client, default registry per process, own port (`METRICS_PORT`, 9464), Prometheus pull.**
   A fixed catalogue with bounded labels; libraries (service-kit, messaging, postgres) register their own.
3. **Logs: pino JSON to stdout → Loki**, labels `service`, `level`, `env` only; `trace_id`/`span_id` as fields.
4. **Traces: OpenTelemetry SDK (Node), OTLP/HTTP, W3C trace context.** Auto: http, fetch (undici), Express
   route handlers, pg. Messaging spans by `@shopflow/messaging`: context captured at OUTBOX WRITE time
   (`create` span + envelope `traceparent`), consumer spans continue it, publisher spans link to it.
5. **Parent-based sampling**, root ratio from environment (production start: 10 %); the gateway does not trust
   an incoming `traceparent`.
6. **Span loss is measured** (`tracing_spans_ended_total` vs `tracing_spans_exported_total`); batching sized
   from the lab (queue 8 192, batch 1 024, 500 ms).
7. **Alerts with runbooks only**, in `alerts.yml`, checked by `promtool`.

## Options considered (tracing through messages)

| | Propagate at publish (worker) | **Capture at outbox write (chosen)** | Instrumentation libraries for amqplib/Kafka |
|---|---|---|---|
| Consumer continues the checkout's trace | ❌ (hangs under the publisher batch) | ✅ (lab: 20/20 checkouts, one trace) | ❌ same problem as publish time |
| Outbox delay visible | ❌ | ✅ create → process gap per hop | ❌ |
| Works for both brokers, no extra deps | ✅ | ✅ | Kafka client (confluent) has none |

## Consequences

- ✅ A checkout is one trace from the edge to CONFIRMED; its logs are one LogQL query; its state is on metrics.
- ✅ Alertable: stuck outbox, overdue sagas, poison messages, pool waiting, schema behind.
- ❌ Tracing costs ~20–30 % CPU per checkout in the order API (lab), largely independent of the sampling ratio;
  capacity numbers must be measured with it on.
- ❌ Three more systems to run (Prometheus, Loki, Jaeger/Tempo), and their storage.
- ⚠️ No OpenTelemetry Collector yet (tail sampling, retries, fan-out); services export directly.

## Revisit when

- Trace volume or cost forces tail sampling → OpenTelemetry Collector with error/latency-based policies.
- Prometheus series exceed ~1 M or retention needs > 15 days → remote storage (Mimir/Thanos).
- The OpenTelemetry metrics SDK reaches parity with prom-client for our use → one SDK for both.
