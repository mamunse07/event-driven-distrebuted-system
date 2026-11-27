#!/usr/bin/env node
/**
 * Back-of-the-envelope capacity estimate for ShopFlow's Scale phase.
 * Change the assumptions, re-run, and see which component becomes the bottleneck.
 */
const A = {
  ordersPerDay: 200_000,
  peakHourShareOfDay: 0.10,      // 10% of daily orders in the busiest hour
  flashSaleMultiplier: 15,       // flash-sale burst vs. normal peak-hour rate
  avgLinesPerOrder: 2.5,
  readRequestsPerOrder: 36,      // browse + search + product pages per placed order
  kafkaEventsPerOrder: 6 + 2.5,  // OrderCreated, InventoryReserved, PaymentInitiated,
                                 // PaymentSucceeded, OrderConfirmed, (cancel paths) + StockLevelChanged per line
  rabbitMessagesPerOrder: 4,     // ReserveInventory, ProcessPayment, CommitReservation, NotificationRequested
  avgEventBytes: 1_000,
  kafkaRetentionDays: 7,
  kafkaReplicationFactor: 3,
  orderRowBytes: 2_000,          // order + lines + saga state + indexes (rough)
  outboxRowBytes: 1_200,
  outboxRetentionDays: 3,
};

const SECONDS_PER_DAY = 86_400;
const r = (n, d = 1) => Number(n.toFixed(d));

const avgOrdersPerSec = A.ordersPerDay / SECONDS_PER_DAY;
const peakOrdersPerSec = (A.ordersPerDay * A.peakHourShareOfDay) / 3600;
const saleOrdersPerSec = peakOrdersPerSec * A.flashSaleMultiplier;

const rows = [
  ['Orders/s (daily average)', r(avgOrdersPerSec, 2)],
  ['Orders/s (peak hour)', r(peakOrdersPerSec)],
  ['Orders/s (flash sale)', r(saleOrdersPerSec)],
  ['Read RPS (flash sale)', Math.round(saleOrdersPerSec * A.readRequestsPerOrder)],
  ['Kafka events/s (flash sale)', Math.round(saleOrdersPerSec * A.kafkaEventsPerOrder)],
  ['Kafka MB/s (flash sale, before replication)', r((saleOrdersPerSec * A.kafkaEventsPerOrder * A.avgEventBytes) / 1e6, 2)],
  ['RabbitMQ msgs/s (flash sale)', Math.round(saleOrdersPerSec * A.rabbitMessagesPerOrder)],
  ['Kafka storage GB (retention × RF)', r((A.ordersPerDay * A.kafkaEventsPerOrder * A.avgEventBytes * A.kafkaRetentionDays * A.kafkaReplicationFactor) / 1e9)],
  ['order_db growth GB/year', r((A.ordersPerDay * A.orderRowBytes * 365) / 1e9)],
  ['Outbox table steady-state MB (per producer, approx.)', Math.round((A.ordersPerDay * A.outboxRowBytes * A.outboxRetentionDays) / 1e6)],
  ['Stock-row updates/s on ONE hot SKU (flash sale, worst case)', Math.round(saleOrdersPerSec * 2)], // reserve + commit
];

console.table(Object.fromEntries(rows.map(([k, v]) => [k, { value: v }])));
