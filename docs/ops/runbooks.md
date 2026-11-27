# ShopFlow — alert runbooks (Part 29)

One section per alert in `infrastructure/observability/alerts.yml`. Each: what the customer sees, the first
three things to look at, the usual causes. Part 37 turns the big ones into full recovery procedures.

**Part 30:** PAGES come only from the SLO burn-rate alerts (`slo-rules.yml`, sections `slo-*` below). Every other
alert is a TICKET: a cause that tells you where to look. When paged, follow `docs/ops/incident-response.md`
(declare, assign an incident commander, mitigate first) and use the cause sections to find the mitigation.
`checkout-errors` and `checkout-slow` (Part 29) are kept as the diagnosis steps of the two checkout SLO pages.

## slo-checkout-availability
**Page:** `CheckoutAvailabilityBudgetBurn1h|6h` — checkout requests fail with 5xx at the edge fast enough to spend
2 % (1 h) or 5 % (6 h) of the 28-day budget. **Customer:** "Something went wrong" at checkout. **First 5 minutes:**
which 5xx (`service:http_errors:ratio_rate5m` by service; gateway `upstream` label) → follow
[checkout-errors](#checkout-errors). **Mitigate before you diagnose:** roll back the last deploy if it started with
it (Part 35); if product-service is failing, the breaker already sheds load — the fix is in product-service.
**Tickets** `…Burn1d|3d`: no one is woken; the owner looks at the top budget consumers this week.

## slo-checkout-latency
**Page:** `CheckoutLatencyBudgetBurn*` — more than 1 % of checkouts take over 1 s at the edge, fast. **Customer:**
a spinner, double clicks (idempotency keys protect them — Part 18). **Look:** [checkout-slow](#checkout-slow);
USE of order-service: `instance:eventloop_lag_p99:seconds`, `service:db_pool_waiting:max`,
`instance:process_cpu:utilization5m`. **Mitigate:** scale out the order API if CPU/event loop is saturated; shed
optional work.

## slo-checkout-completion
**Page:** `CheckoutCompletionBudgetBurn*` — accepted orders are not decided within 60 s. The edge may look
PERFECT (202s) — this is the async journey. **Customer:** order stays "pending", then may be cancelled by our
timeout (Part 16). **Look, in this order:** `QueueWithoutConsumers` / `TargetDown` tickets (a worker is gone);
`outbox:oldest_pending_age:max_seconds` (nothing is being published); `queue:messages_ready:sum` per queue
(where the work piles up); `checkout_sagas_overdue{awaiting}` (which step waits); `KafkaConsumerBehind`.
**Mitigate:** restart/scale the worker that owns the stuck queue; do NOT purge queues — every message is an order.
**After:** `npm run sagas` to see overdue sagas; the timeouts will cancel and refund (Part 16), check the count.

## slo-catalog-availability
**Page:** `CatalogAvailabilityBudgetBurn*` — product pages or search answer 5xx. **Customer:** cannot browse,
so cannot buy. **Look:** product-service and search-service RED (`service:http_errors:ratio_rate5m`), their
database pools, Elasticsearch/OpenSearch health (Part 13). **Mitigate:** roll back; serve search from the last
good index alias (Part 13).

## checkout-errors
**Customer:** "Something went wrong" at checkout. **Look:** gateway 5xx by `upstream`; order-service
`http_server_request_duration_seconds{status_class="5xx"}`; a failing trace in Jaeger (`error=true`, service
api-gateway, route orders.checkout) and its logs (Loki: `| json | trace_id="…"`). **Usual causes:** product-service
down and the circuit open (Part 25: 503 + Retry-After), database unreachable, deadline exceeded (504).

## checkout-slow
**Customer:** a spinner. **Look:** p99 by part: gateway → order API → price lookup (`GET` span) → database
(`db_transaction_duration_seconds`, `db_client_connections{state="waiting"}`); event-loop lag of order-service.
**Usual causes:** slow product-service, pool waiting (Part 27.2), a slow query (Part 27.1), CPU near the knee.

## sagas-overdue
**Customer:** order stays "pending". **Look:** `checkout_sagas_oldest_age_seconds{awaiting}` (SagasStuck, Part 38.14 — does not flap with re-sends) and `checkout_sagas_overdue{awaiting}`; `npm run sagas`; the consumer
of the awaited reply (`messaging_process_messages_total` by destination); the outbox of the service that should
reply. **Usual causes:** a worker down, a broker down, a poison message blocking a Kafka partition.

## duplicate-charge
**Customer:** "I was charged twice". **Look:** first the order count — one order with two charges is a PSP or
reconciliation problem (Part 18.3: compare PayFast's list); two orders is a double submit. Two orders, same customer,
same total, < 60 s apart (Part 38.6):
`SELECT a.customer_id, a.id, b.id FROM orders a JOIN orders b ON b.customer_id = a.customer_id AND b.total_minor =
a.total_minor AND b.created_at > a.created_at AND b.created_at < a.created_at + interval '60 seconds' WHERE a.status =
'CONFIRMED' AND b.status = 'CONFIRMED';` **Do:** confirm with the customer, cancel and refund the second order
(compensation, Part 16). Many hits after a client release → that client makes a key per click.

## outbox-stuck
**Customer:** orders accepted but nothing happens next. **Look:** `outbox_publisher_leader` (is anyone leading?);
`tracing`/logs of the worker ("outbox publish failed"); broker health. **Usual causes:** worker not running,
RabbitMQ/Kafka unreachable (the outbox keeps everything — Part 17), a database lock (Part 27).

## outbox-parked
**Customer:** one order stuck. **Look:** `npm run outbox` (backlog and parked rows, with `last_error`). **Usual causes:** unroutable
message (topology), message too large. Fix the cause, then `npm run outbox -- --requeue <id…>` (Part 17.4).

## poison-messages
**Look:** the DLQ (`npm run dlq`) or the blocked partition (`kafka_consumer_last_record_age_seconds` grows on one
partition only); the poison record's `traceparent` leads to the trace that produced it. **Usual causes:** a
contract violation (Part 14), a bug in a new consumer version (Part 28.5). **Blocked partition of a blocking consumer (the saga):** the
log line `poison record — partition BLOCKED` names topic, partition and offset; only orders on that partition wait
(`checkout_sagas_oldest_age_seconds` grows, the other partitions' records keep flowing). A bug in US → fix and deploy,
the record is then processed. Garbage that no version can process → write its coordinates into the incident, stop
the order workers, `node tools/kafka-skip.js order-service.checkout-saga <topic> <partition> <offset> --confirm`,
start them. Then find the producer (the record's `producer`, its trace). Part 39.2.

## payment-psp-slow
**Customer:** orders stay "awaiting payment" longer; nobody fails yet. **Look:** `psp_request_duration_seconds` by
outcome (ok vs `timeout`), `rabbitmq_detailed_queue_messages_unacked{queue="payment-service.process"}` pinned at
prefetch × consumers (= saturated), PayFast's status page. **Arithmetic (Little's law):** payments/s = in-flight ÷
latency; 2 pods × prefetch 10 at 6 s = 3.3/s. **Do:** nothing that adds load to PayFast (no prefetch raise while it
struggles); if the backlog's age approaches the saga's payment timeout (15 min), consider the checkout banner. Part 38.5.

## payment-psp-circuit-open
**Customer:** new payments wait (consumers paused, messages safe in the queue); orders already charged are fine.
**Look:** `psp_request_duration_seconds_count{outcome="timeout"}` vs `unavailable`; the circuit closes by itself
(half-open trial every 5 s). **After:** reconciliation (Part 18.3) settles payments whose call timed out — a timed-out
charge may have gone through (the lab saw it: `psp-port.test.js`). Part 38.5.

## consumer-lag
**Look:** record age vs `npm run kafka:lag` (records behind); since Part 38.17 the age is computed at scrape time — it
grows while a handler is stuck and is 0 for an idle partition, so it no longer fires for a quiet topic after a replay; `messaging_process_duration_seconds` of that group;
partitions paused by a circuit (Part 26.6). **Usual causes:** slow downstream, too few consumers for the
partitions, one hot partition (Part 27.5).

## queue-backlog
**Look:** RabbitMQ `rabbitmq_detailed_queue_messages_ready{queue}`, consumers per queue, unacked messages.
**Usual causes:** consumer down or paused (PSP circuit open, Part 26.6), prefetch too low, a retry storm.

## queue-without-consumers
**Customer:** whatever that queue does stops happening (payment queue → orders stay "pending"). **Look:**
`rabbitmq_detailed_queue_consumers{queue}`; is the worker process up (`up`, `TargetDown`), crash-looping
(`instance:process_restarts:increase1h`), or up but disconnected (its logs: "channel closed")? **Usual causes:** the
worker was killed or failed its readiness, a deploy scaled it to 0, a consumer cancelled by the broker
(quorum queue leader moved — Part 11). Added after the Part 30 lab postmortem.

## db-pool
**Look:** `db_client_connections{state="waiting"}` by service and pool; `pg_stat_activity` (long transactions);
PgBouncer `SHOW POOLS` (`cl_waiting`). **Usual causes:** slow queries, too many pods for the connection budget
(`npm run check:connections` — HPA max + surge, Part 38.10), a pool too small for the in-flight limit (Part 27.2).

## schema-behind
**Look:** the migration Job's logs; `pgmigrations`; the new pods' readiness (`schema: behind`). **Usual causes:**
the migration failed or waits on a lock (`lock_timeout` retries, Part 28.2). The old pods keep serving.
