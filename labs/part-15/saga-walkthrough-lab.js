#!/usr/bin/env node
/**
 * Part 15.5 lab — the checkout as a SAGA: a sequence of LOCAL transactions, each with a
 * compensation or a retry, driven by the order's state. Uses ShopFlow's REAL Order aggregate
 * (its state machine is the saga state) and the fake PayFast from payment-service.
 *
 * ⚠️ The orchestrator below is a TOY: everything runs in one process, "services" are function
 * calls, nothing is persisted between steps except the aggregate object. Part 16 builds the real
 * one (messages, persistence, timeouts). The point here is the SHAPE: which step is undone how.
 *
 *   node labs/part-15/saga-walkthrough-lab.js
 */
import { Order } from '../../services/order-service/src/domain/order.js';
import { OrderLine } from '../../services/order-service/src/domain/order-line.js';
import { ShippingAddress } from '../../services/order-service/src/domain/shipping-address.js';
import { createFakePayFast } from '../../services/payment-service/src/adapters/psp/fake-payfast.js';
import { PspUnavailableError } from '../../services/payment-service/src/adapters/psp/errors.js';

// ---------------------------------------------------------------- "inventory-service" (local ACID per call)
function createInventory(stock) {
  const onHand = new Map(Object.entries(stock));
  const held = new Map();                                     // orderId → { sku, qty }
  const committed = new Set();
  return {
    reserve(orderId, sku, qty) {                              // step 2
      if (held.has(orderId)) return true;                     // idempotent
      if ((onHand.get(sku) ?? 0) < qty) return false;
      onHand.set(sku, onHand.get(sku) - qty);
      held.set(orderId, { sku, qty });
      return true;
    },
    release(orderId) {                                        // compensation of step 2
      const h = held.get(orderId);
      if (!h || committed.has(orderId)) return;               // idempotent; never release a sold unit
      onHand.set(h.sku, onHand.get(h.sku) + h.qty);
      held.delete(orderId);
    },
    commit(orderId) { if (held.has(orderId)) committed.add(orderId); },   // step 4, retriable
    available: (sku) => onHand.get(sku) ?? 0,
    isHeld: (orderId) => held.has(orderId) && !committed.has(orderId),
    isSold: (orderId) => committed.has(orderId),
  };
}

// ---------------------------------------------------------------- the toy orchestrator
class Crash extends Error {}
const address = new ShippingAddress({ recipientName: 'Test', line1: 'Musterstraße 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' });

function placeOrder(id, sku) {
  return Order.place({
    id, customerId: 'usr_1', currency: 'EUR', shippingAddress: address,
    lines: [OrderLine.of({ sku, productName: sku, unitPriceMinor: 899, currency: 'EUR', quantity: 1 })],
  });
}

/** Drives the saga from WHATEVER state the order is in — so a restart simply calls it again. */
async function drive(ctx, { crashAfterCharge = false } = {}) {
  const { order, inventory, psp, log } = ctx;
  const sku = order.lines[0].sku.value;
  for (;;) {
    switch (order.status) {
      case 'PENDING':                                          // step 2: compensatable
        if (inventory.reserve(order.id, sku, 1)) { order.markInventoryReserved(); log.push('ReserveInventory → reserved'); }
        else { order.markInventoryReservationFailed('INSUFFICIENT_STOCK'); log.push('ReserveInventory → failed → order CANCELLED'); }
        break;
      case 'AWAITING_PAYMENT': {                               // step 3: the PIVOT
        let result;
        for (let attempt = 1; !result; attempt += 1) {
          try {
            result = await psp.charge({ idempotencyKey: `pay_${order.id}`, amount: 899, currency: 'EUR', paymentToken: ctx.token });
          } catch (err) {
            if (!(err instanceof PspUnavailableError) || attempt === 3) throw err;
            log.push(`ProcessPayment → ${err.message} → retry, SAME key`);
          }
        }
        if (result.outcome !== 'succeeded') { order.markPaymentFailed(result.reason); log.push(`ProcessPayment → ${result.reason}`); break; }
        if (crashAfterCharge) { log.push('ProcessPayment → charged … ORCHESTRATOR CRASHED before recording it'); throw new Crash(); }
        order.markPaymentSucceeded(result.providerRef);
        log.push('ProcessPayment → succeeded → order CONFIRMED');
        break;
      }
      case 'CANCELLING':                                       // compensation of step 2
        inventory.release(order.id);
        order.markInventoryReleased();
        log.push('compensate: ReleaseInventory → order CANCELLED');
        break;
      case 'CONFIRMED':                                        // step 4: after the pivot only FORWARD
        inventory.commit(order.id);
        log.push('CommitReservation (retriable, idempotent)');
        return;
      case 'CANCELLED':
        return;
      default:
        throw new Error(`unexpected state ${order.status}`);
    }
  }
}

// ---------------------------------------------------------------- scenarios
const rows = [];
async function scenario(name, { sku = 'MUG-BLUE', token = 'tok_ok', setup, crash = false }) {
  const inventory = createInventory({ 'MUG-BLUE': 5, 'LAST-ONE': 0 });
  const psp = createFakePayFast();
  setup?.(psp);
  const ctx = { order: placeOrder(`ord_${rows.length + 1}`, sku), inventory, psp, token, log: ['order PENDING (local tx)'] };
  try {
    await drive(ctx, { crashAfterCharge: crash });
  } catch (err) {
    if (!(err instanceof Crash)) throw err;
    ctx.log.push('restart → drive() again from the stored state');
    await drive(ctx);                                         // recovery = run the same saga again
  }
  const charges = psp.chargedCount(`pay_${ctx.order.id}`);
  const ok = ctx.order.status === 'CONFIRMED'
    ? charges === 1 && inventory.isSold(ctx.order.id)
    : charges === 0 && !inventory.isHeld(ctx.order.id);
  rows.push({ scenario: name, steps: ctx.log.join(' ▸ '), final: ctx.order.status, charges, 'stock held': inventory.isHeld(ctx.order.id), consistent: ok ? '✔' : '✘' });
}

await scenario('1 happy path', {});
await scenario('2 out of stock', { sku: 'LAST-ONE' });
await scenario('3 card declined', { token: 'tok_declined' });
await scenario('4 PSP timeout AFTER charging', { setup: (psp) => psp.failNext({ afterCharge: true }) });
await scenario('5 crash after charge, before confirm', { crash: true });

for (const r of rows) {
  console.log(`\n${r.scenario}  →  ${r.final}, charges ${r.charges}, stock held ${r['stock held']}, consistent ${r.consistent}`);
  console.log(`   ${r.steps}`);
}

// ---------------------------------------------------------------- the price of no isolation
// Saga steps commit one by one, so other transactions SEE intermediate states.
const inventory = createInventory({ 'LAST-ONE': 1 });
const psp = createFakePayFast();
const a = { order: placeOrder('ord_A', 'LAST-ONE'), inventory, psp, token: 'tok_declined', log: [] };
const b = { order: placeOrder('ord_B', 'LAST-ONE'), inventory, psp, token: 'tok_ok', log: [] };
inventory.reserve('ord_A', 'LAST-ONE', 1); a.order.markInventoryReserved();     // A holds the last unit…
await drive(b);                                                                   // …B arrives now
await drive(a);                                                                   // A's card is declined
console.log('\n6 no isolation: A reserves the last unit, B checks out, then A\'s card is declined');
console.log(`   B: ${b.order.status} (${b.order.cancellationReason}) · A: ${a.order.status} · unit available again: ${inventory.available('LAST-ONE')}`);
console.log('   B was refused stock that was released moments later: no rule was broken, but B saw an');
console.log('   intermediate state of A\'s saga. 2PC would have made B wait; a saga makes B see it.');
