# ShopFlow — observability (Part 29)

Status: baseline since Part 29 (ADR-025). Evidence: `labs/part-29/`, `packages/observability/test/`.

Three signals, three different questions:

| Signal | Question it answers | Cost driver | ShopFlow |
|---|---|---|---|
| **Metrics** | *Is* something wrong, how much, since when? (alerts, dashboards, capacity) | number of **series** (label values) | prom-client → Prometheus, 15 s scrape |
| **Logs** | *What* exactly happened in this one request/message? | bytes ingested and kept | pino JSON → stdout → Loki (Promtail/Alloy) |
| **Traces** | *Where* did the time go, across services and the outbox? | spans × sampling rate | OpenTelemetry → OTLP → Jaeger (Tempo works the same) |

Everything is joined by **ids**: `trace_id`/`span_id` in every log line written inside a span; the trace id
in Jaeger; `x-request-id`/`x-correlation-id` (Part 22.4) for support conversations.

---

## 1. How a process is instrumented

```
node --import @shopflow/observability/register src/api.js      # every start/dev script since Part 29
```

| Variable | Effect |
|---|---|
| `OTEL_SERVICE_NAME` (else `SERVICE_NAME`) | `service.name` of spans; `service` label of metrics |
| `SERVICE_VERSION` (else `npm_package_version`) | `shopflow_build_info{version}`, `service.version` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no endpoint → no tracing at all (zero spans, small residual cost) |
| `OTEL_TRACES_SAMPLER_ARG` | root sampling ratio (default 1; production: §4) |
| `OTEL_TRUST_INCOMING_TRACEPARENT=false` | **api-gateway only**: a client's `traceparent` is ignored |
| `OTEL_BSP_MAX_QUEUE_SIZE` / `_MAX_EXPORT_BATCH_SIZE` / `_SCHEDULE_DELAY` | span batching (defaults 8 192 / 1 024 / 500 ms) |
| `METRICS_PORT` | `/metrics` on its own port (9464 in Kubernetes); never through the gateway |

Auto-instrumented: incoming/outgoing HTTP (`node:http` **and** `fetch`/undici), Express route handlers (not
every middleware), `pg` queries (statement text, never parameter values). Messaging: by `@shopflow/messaging`.

## 2. Metrics catalogue

Rules: units in names, base units (seconds, bytes), counters end in `_total`; **labels only from bounded
sets** — route template, status class, queue, topic, outbox, consumer group. Never an id, a raw URL, an
e-mail or an error message (lab: one raw-path label turned 14 series into 280 000 and a 39 MB scrape).

| Metric | Type | Labels | Where |
|---|---|---|---|
| `gateway_request_duration_seconds` | histogram | route (id), upstream, method, status_class | api-gateway |
| `http_server_request_duration_seconds` | histogram | method, route (template), status_class | every service (service-kit) |
| `messaging_process_messages_total` | counter | system, destination, outcome (ok, retry, redelivered, poison, error) | every consumer |
| `messaging_process_duration_seconds` | histogram | system, destination | every consumer |
| `kafka_consumer_last_record_age_seconds` | gauge | group, topic, partition | Kafka consumers |
| `outbox_pending_messages`, `outbox_oldest_pending_age_seconds`, `outbox_parked_messages`, `outbox_publisher_leader` | gauge | outbox | workers (read at scrape) |
| `outbox_published_messages_total` | counter | outbox, outcome | workers |
| `db_client_connections` | gauge | pool, state (total, idle, waiting) | every pg pool |
| `db_transaction_duration_seconds` | histogram | outcome (commit, rollback) | `unitOfWork` |
| `checkout_sagas_running`, `checkout_sagas_overdue` | gauge | awaiting | order worker |
| `shopflow_schema_ready` | gauge | — | order-service (Part 28.4) |
| `shopflow_build_info` | gauge | version, node_version | every process |
| `tracing_spans_ended_total`, `tracing_spans_exported_total` | counter | result | every traced process |
| Node runtime (`nodejs_eventloop_lag_*`, heap, GC) | — | — | every process |
| Broker side: `rabbitmq_detailed_queue_messages_ready{queue}` | gauge | queue | RabbitMQ (rabbitmq_prometheus) |

**Dashboard queries** (all run against the lab's Prometheus; Grafana itself could not be installed here):

```promql
# checkout latency the customer sees, p99
histogram_quantile(0.99, sum by (le) (rate(gateway_request_duration_seconds_bucket{route="orders.checkout"}[5m])))
# checkout error ratio at the edge
sum(rate(gateway_request_duration_seconds_count{route="orders.checkout",status_class="5xx"}[5m]))
  / sum(rate(gateway_request_duration_seconds_count{route="orders.checkout"}[5m]))
# messages per second by consumer and outcome
sum by (destination, outcome) (rate(messaging_process_messages_total[5m]))
# is the outbox moving?
max by (outbox) (outbox_oldest_pending_age_seconds)
# who waits for a database connection?
max by (service, pool) (db_client_connections{state="waiting"})
# which version runs where (before a contract step, Part 28)
count by (service, version) (shopflow_build_info)
# are we losing spans?
sum by (service) (rate(tracing_spans_ended_total[5m])) - sum by (service) (rate(tracing_spans_exported_total{result="ok"}[5m]))
```

Alert rules: `infrastructure/observability/alerts.yml` (checked with `promtool`); each has a runbook in
`docs/ops/runbooks.md`. **Part 30:** `CheckoutErrorsHigh` and `CheckoutSlow` were removed — PAGES now come only
from the SLO burn-rate alerts (`slo-rules.yml`, generated from `slos.yaml`, see `slo.md`); `alerts.yml` holds
cause alerts with `severity: ticket` (10 rules, incl. `QueueWithoutConsumers`). RED/USE recording rules:
`red-use-rules.yml`.

## 3. Logs

- One JSON object per line (pino), to stdout; the platform ships it (Promtail/Alloy → Loki).
- Every line written inside a span has `trace_id` and `span_id` (logger `mixin`).
- **Loki labels: `service`, `level`, `env` — nothing else.** Ids are fields, filtered at query time:
  `{service="order-service"} | json | trace_id="…"`. A label per trace id would create a stream per request.
- Redaction at the source (Part 24.9) still applies; `trace_id` is not personal data, `userId` is pseudonymous.
- Probes are not logged; requests log once (`request completed`), with route template and duration.

## 4. Traces

- **W3C trace context** (`traceparent`) on HTTP; **inside the envelope** for messages.
- **Through the outbox (29.6):** the context is captured when a message is WRITTEN (a `create <destination>`
  PRODUCER span; `traceparent` in the envelope), so the consumer continues the checkout's trace. The
  publisher's batch span (`publish outbox`) is its own trace, **linked** to every message it sent.
  Lab: one checkout = one trace across gateway, order API, order worker, inventory and payment workers
  (20 of 20), 6 message hops, ~90 spans per checkout (about 20 of them in the order API).
- **At the edge, inject-only:** the gateway ignores an incoming `traceparent` (a client must not choose our
  trace ids or force sampling) and starts the trace itself.
- **Sampling: parent-based.** Only roots (the gateway, timers) roll the dice; everybody downstream follows,
  so a trace is complete or absent. Production: 10 % of checkouts, plus 100 % of what the gateway marks as
  errors is the job of tail sampling in an OpenTelemetry Collector (not built — §6).
- **Cost (lab, 100 checkouts/s):** +21–31 % CPU per checkout, ~2 ms p50, whatever the sampling ratio — the
  instrumentation, not the export, costs most. Sampling cuts what is SENT: 16.5 KB per checkout at 100 %
  (21 spans × ~790 B OTLP/JSON, the cost lab's order API process). **Near the knee (200/s), where one checkout
  already cost 3.6 ms of a single core, tracing (+32–50 % CPU, even at 1 % sampling) pushed p50 from 12 ms
  to over a second.** Capacity plans (Part 25) are measured WITH instrumentation on.

## 5. What every new component must do

1. Start through `--import @shopflow/observability/register`; set `OTEL_SERVICE_NAME`, `METRICS_PORT`.
2. Consumers via `@shopflow/messaging` (spans and metrics come with it); outbox writes via `createPgOutbox`.
3. A new metric: name with unit, bounded labels, a line in the catalogue above, and an alert only with a runbook.
4. Log with the request/message logger (`req.log`), never `console.log`.

## 6. Gaps (honest)

- **No OpenTelemetry Collector:** services export straight to Jaeger. A collector (batching, retries, tail
  sampling, routing to Tempo) is the production shape; not built or measured here.
- **Grafana** could not be installed in the lab environment (download blocked): the data-source file is
  written but not loaded; the PromQL above was run against the real Prometheus.
- **RabbitMQ/Kafka client spans** (`amqplib` connection, Kafka produce/fetch) are not instrumented: the
  messaging spans are ours (create/publish/process). Broker internals come from broker metrics.
- **product-service** (MongoDB) still cannot run here; its instrumentation is the same register hook, untested.
- **Kafka lag in records** comes from the broker side (`npm run kafka:lag`, a Kafka exporter); the consumer
  exports record AGE, which stops moving when the consumer is stuck — alert on both.
