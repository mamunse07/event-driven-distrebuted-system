#!/usr/bin/env node
/**
 * Part 16.1–16.2 lab — the SAME checkout as a CHOREOGRAPHY: no orchestrator, every service
 * reacts to the others' events. In-process (an async event bus, Map-based "databases") so that
 * the shape is visible; the real messaging is in the orchestration lab.
 *
 *   1. it works: happy path, declined card (PaymentFailed → ReleaseInventory → CancelOrder), no stock
 *   2. "what state is order X in?" — nobody knows the whole answer
 *   3. a lost event: who notices?
 *   4. the event-dependency graph, and what a new step (fraud check) costs in each style
 *
 *   node labs/part-16/choreography-lab.js
 */
import { setImmediate as tick } from 'node:timers/promises';

function createBus() {
  const subs = new Map();                                     // eventType → [{ service, handler }]
  const log = [];
  let drop = null;
  return {
    subscribe(service, type, handler) { subs.set(type, [...(subs.get(type) ?? []), { service, handler }]); },
    async publish(from, type, payload) {
      log.push(`${from}: ${type}`);
      if (drop?.(type, payload)) { log.push(`   ✂ ${type} lost`); return; }
      await tick();                                           // asynchronous delivery
      for (const { handler } of subs.get(type) ?? []) await handler(payload);
    },
    graph: () => [...subs.entries()].flatMap(([type, list]) => list.map((s) => ({ type, consumer: s.service }))),
    log, dropWhen(fn) { drop = fn; },
  };
}

/** Each service: its own state, its own subscriptions. Nobody owns "the checkout". */
function wire(bus, { stock = 5, fraudCheck = false } = {}) {
  const orders = new Map();
  const inventory = { onHand: stock, held: new Map() };
  const payments = new Map();

  // order-service: knows only the ORDER's status
  bus.subscribe('order', 'PaymentSucceeded', async ({ orderId }) => { orders.set(orderId, 'CONFIRMED'); await bus.publish('order', 'OrderConfirmed', { orderId }); });
  bus.subscribe('order', 'InventoryReservationFailed', async ({ orderId }) => { orders.set(orderId, 'CANCELLED'); });
  bus.subscribe('order', 'InventoryReleased', async ({ orderId }) => { orders.set(orderId, 'CANCELLED'); await bus.publish('order', 'OrderCancelled', { orderId }); });

  // inventory-service: reserves on OrderCreated, releases on PaymentFailed, commits on PaymentSucceeded
  bus.subscribe('inventory', 'OrderCreated', async ({ orderId, qty }) => {
    if (inventory.onHand < qty) return bus.publish('inventory', 'InventoryReservationFailed', { orderId });
    inventory.onHand -= qty;
    inventory.held.set(orderId, qty);
    return bus.publish('inventory', 'InventoryReserved', { orderId });
  });
  bus.subscribe('inventory', 'PaymentFailed', async ({ orderId }) => {
    inventory.onHand += inventory.held.get(orderId) ?? 0;
    inventory.held.delete(orderId);
    await bus.publish('inventory', 'InventoryReleased', { orderId });
  });
  bus.subscribe('inventory', 'PaymentSucceeded', async ({ orderId }) => { inventory.held.delete(orderId); });

  // payment-service: charges when stock is reserved (or, with a fraud step, when fraud passed)
  const charge = async ({ orderId }) => {
    const ok = !orderId.includes('declined');
    payments.set(orderId, ok ? 'SUCCEEDED' : 'FAILED');
    await bus.publish('payment', ok ? 'PaymentSucceeded' : 'PaymentFailed', { orderId });
  };
  if (!fraudCheck) bus.subscribe('payment', 'InventoryReserved', charge);
  else {
    bus.subscribe('fraud', 'InventoryReserved', async ({ orderId }) => bus.publish('fraud', 'FraudCheckPassed', { orderId }));
    bus.subscribe('payment', 'FraudCheckPassed', charge);
  }

  return {
    async checkout(orderId, qty = 1) { orders.set(orderId, 'PENDING'); await bus.publish('order', 'OrderCreated', { orderId, qty }); },
    where: (orderId) => ({ order: orders.get(orderId), inventory: inventory.held.has(orderId) ? 'HELD' : '-', payment: payments.get(orderId) ?? '-' }),
    inventory,
  };
}

// ---------------------------------------------------------------- 1. it works
console.log('1. Choreography: each service reacts; the flow exists only as the sum of subscriptions');
for (const [label, id, stock] of [['happy path', 'ord_ok', 5], ['card declined', 'ord_declined', 5], ['no stock', 'ord_nostock', 0]]) {
  const bus = createBus();
  const sys = wire(bus, { stock });
  await sys.checkout(id);
  await tick(); await tick();
  console.log(`   ${label.padEnd(14)} → ${JSON.stringify(sys.where(id))}`);
  console.log(`      ${bus.log.join(' ▸ ')}`);
}

// ---------------------------------------------------------------- 2 + 3. a lost event
console.log('\n2–3. PaymentSucceeded is lost on the way to order-service (e.g. a consumer bug skipped it)');
{
  const bus = createBus();
  const sys = wire(bus);
  bus.dropWhen((type) => type === 'PaymentSucceeded');
  await sys.checkout('ord_lost');
  await tick(); await tick();
  console.log(`   state per service: ${JSON.stringify(sys.where('ord_lost'))}`);
  console.log('   order: PENDING forever · inventory: still HELD (never committed) · payment: SUCCEEDED');
  console.log('   → the customer paid; no service is responsible for noticing, because no service owns the checkout.');
  console.log('     (orchestration: the saga awaits PAYMENT with a deadline → status query → the stuck order surfaces)');
}

// ---------------------------------------------------------------- 4. dependency graph and change cost
const edges = (bus) => {
  const producers = { OrderCreated: 'order', OrderConfirmed: 'order', OrderCancelled: 'order', InventoryReserved: 'inventory', InventoryReservationFailed: 'inventory', InventoryReleased: 'inventory', PaymentSucceeded: 'payment', PaymentFailed: 'payment', FraudCheckPassed: 'fraud' };
  return [...new Set(bus.graph().map(({ type, consumer }) => `${producers[type]} → ${consumer}`))].sort();
};
const before = createBus(); wire(before);
const after = createBus(); wire(after, { fraudCheck: true });
const subsOf = (bus, svc) => bus.graph().filter((g) => g.consumer === svc).map((g) => g.type).sort().join(',');
const changed = ['order', 'inventory', 'payment', 'fraud'].filter((s) => subsOf(before, s) !== subsOf(after, s));

console.log('\n4. Who listens to whom (event dependencies):');
console.log(`   ${edges(before).join(' · ')}`);
console.log('   order → inventory → payment → inventory → order: a CYCLE of knowledge — every service knows the others\' events.');
console.log('\n   Adding a fraud check between reservation and payment:');
console.log(`   choreography:  services that change → ${changed.join(', ')} — payment (another team) must stop listening to InventoryReserved`);
console.log('   orchestration: services that change → order (the process owner\'s step table), fraud — payment and inventory untouched');
