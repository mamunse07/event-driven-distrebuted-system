import { counter, histogram } from '@shopflow/observability';

/**
 * Part 30.1 — the checkout COMPLETION SLI: "an accepted order reaches a final state within 60 s".
 *
 * The edge's availability SLI (202 vs 5xx) cannot see an order that was accepted and then never finished
 * (a worker down, a stuck partition): the customer got 202 and waits forever. So:
 *   denominator  checkout_orders_placed_total                 (API: a new order accepted, not an idempotent replay)
 *   numerator    checkout_completion_seconds_bucket{le="60", outcome!="cancelled_by_system"}  (worker)
 * An order that never completes is simply missing from the numerator — the SLI falls, as it should.
 * Outcomes: confirmed · cancelled_by_customer (card declined, out of stock: a correct, fast answer) ·
 * cancelled_by_system (our timeouts: we failed the customer, whatever the latency).
 */
export const COMPLETION_BUCKETS = [5, 15, 30, 60, 120, 300, 900, 1800];

export const ordersPlaced = () => counter({
  name: 'checkout_orders_placed_total', help: 'New orders accepted (202, not an idempotent replay)',
});
const completion = () => histogram({
  name: 'checkout_completion_seconds', help: 'From order placed to CONFIRMED/CANCELLED',
  labelNames: ['outcome'], buckets: COMPLETION_BUCKETS,
});

export const outcomeOf = ({ status, reason }) => {
  if (status === 'CONFIRMED') return 'confirmed';
  return /TIMEOUT/.test(reason ?? '') ? 'cancelled_by_system' : 'cancelled_by_customer';
};

/** onCompleted port of the checkout saga. */
export function observeCheckoutCompletion(c) {
  completion().observe({ outcome: outcomeOf(c) }, Math.max(0, (c.completedAt - c.placedAt) / 1000));
}
