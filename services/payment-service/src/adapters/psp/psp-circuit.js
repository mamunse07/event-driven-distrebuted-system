import { createCircuit } from '@shopflow/resilience';
import { histogram, gauge } from '@shopflow/observability';
import { PspUnavailableError } from './errors.js';

// Part 38.5: what PayFast does, seen from our side — latency per call and outcome, and the circuit's state.
const pspDuration = () => histogram({
  name: 'psp_request_duration_seconds', help: 'PayFast calls, by operation and outcome (ok, error, unavailable, timeout, circuit_open) — a declined card is an ok call',
  labelNames: ['operation', 'outcome'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 7.5, 10, 15, 30],
});
const circuitOpen = () => gauge({ name: 'psp_circuit_open', help: '1 while the PayFast circuit is open (or half-open), else 0' });
/**
 * Upper bound of one PSP call. Part 38.5: until then it lived only here as a NUMBER — "the real adapter's HTTP
 * timeout" — and in the reconciliation guard's arithmetic (worker.js), but nothing enforced it: with PayFast at
 * 15 s every call took 15 s, the circuit never opened (it counts PspUnavailableError, and a slow call is not one),
 * and a hung call could outlive RECONCILE_AFTER_MS — reconciliation would settle a payment whose charge was still
 * in flight. Now the PORT enforces it, whatever adapter is behind it: past the limit the outcome is UNKNOWN,
 * exactly like a network timeout (PspUnavailableError → retry with the same idempotency key → reconciliation).
 */
export const PSP_CALL_TIMEOUT_MS = 10_000;

function withTimeout(promise, ms, operation) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new PspUnavailableError(`PayFast ${operation} exceeded ${ms} ms — outcome unknown`), { timedOut: true })), ms);
  });
  promise.catch(() => {});                          // the abandoned call may still settle; nobody listens to it any more
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const outcomeOf = (err) => (!err ? 'ok' : err.circuitOpen ? 'circuit_open' : err.timedOut ? 'timeout' : err instanceof PspUnavailableError ? 'unavailable' : 'error');

/**
 * PSP port + circuit breaker (Part 25.2; closes the API10 gap of Part 24).
 *
 * When PayFast is down, every ProcessPayment would wait for its full call timeout (10 s) holding a
 * consumer slot, and keep hitting a provider that is already struggling. With the circuit open the
 * call fails in microseconds with the SAME error a timeout gives — PspUnavailableError, "outcome
 * unknown" — so nothing else changes: the message takes its delayed retry (Part 10) with the same
 * idempotency key, and reconciliation (Part 18) still settles anything left INITIATED.
 *
 * Only PspUnavailableError counts as a failure. A declined card is an answer, and an idempotency
 * conflict is our bug — neither says PayFast is unhealthy.
 */
export function withPspCircuit(psp, { logger, options = {}, callTimeoutMs = PSP_CALL_TIMEOUT_MS } = {}) {
  const circuit = createCircuit({
    name: 'payfast',
    callTimeoutMs,
    // Part 38.5: 30 s — a timed-out call's fire and its failure in ONE window (assertWindowCoversCall). Longer is
    // not better: successes from before the slowdown stay in the window and dilute the error rate.
    rollingCountTimeout: 3 * callTimeoutMs,
    rollingCountBuckets: 10,
    isFailure: (err) => err instanceof PspUnavailableError,
    onOpen: () => Object.assign(new PspUnavailableError('PayFast circuit open: not called'), { circuitOpen: true }),
    logger,
    ...options,
  });
  circuitOpen().set(0);
  circuit.onStateChange((state) => circuitOpen().set(state === 'closed' ? 0 : 1));
  const call = (operation, fn) => async (arg) => {
    const end = pspDuration().startTimer({ operation });
    try {
      const result = await circuit.run(() => withTimeout(fn(arg), callTimeoutMs, operation));
      end({ outcome: 'ok' });
      return result;
    } catch (err) {
      end({ outcome: outcomeOf(err) });
      throw err;
    }
  };
  return {
    charge: call('charge', (req) => psp.charge(req)),
    refund: call('refund', (req) => psp.refund(req)),
    lookup: call('lookup', (key) => psp.lookup(key)),
    circuit,
  };
}
