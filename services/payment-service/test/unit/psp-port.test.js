// Part 38.5 — the PSP port enforces the call timeout, whatever adapter is behind it.
import { describe, it, expect } from 'vitest';
import { withPspCircuit, PSP_CALL_TIMEOUT_MS } from '../../src/adapters/psp/psp-circuit.js';
import { createFakePayFast } from '../../src/adapters/psp/fake-payfast.js';
import { PspUnavailableError } from '../../src/adapters/psp/errors.js';

const charge = (key) => ({ idempotencyKey: key, amount: 1999, currency: 'EUR', paymentToken: 'tok_ok' });

describe('PSP port: call timeout (Part 38.5)', () => {
  it('the documented budget is 10 s', () => {
    expect(PSP_CALL_TIMEOUT_MS).toBe(10_000);
  });

  it('a slow PayFast becomes "outcome unknown" at the limit — and may still have charged', async () => {
    const fake = createFakePayFast({ latency: { ms: 300, window: null } });
    const psp = withPspCircuit(fake, { callTimeoutMs: 100 });
    const err = await psp.charge(charge('pay_1')).catch((e) => e);
    expect(err).toBeInstanceOf(PspUnavailableError);
    expect(err.message).toMatch(/exceeded 100 ms — outcome unknown/);
    await new Promise((r) => { setTimeout(r, 400); });
    expect(fake.chargedCount('pay_1')).toBe(1);                     // the abandoned call charged
    // the retry with the SAME idempotency key gets the stored result and moves no money
    const fast = withPspCircuit(fake, { callTimeoutMs: 1_000 });
    const retried = await fast.charge(charge('pay_1'));
    expect(retried.outcome).toBe('succeeded');
    expect(fake.chargedCount('pay_1')).toBe(1);
  });

  it('timeouts count against the circuit: ten slow calls (in parallel, like prefetch 10) open it, the eleventh is not made', async () => {
    const fake = createFakePayFast({ latency: { ms: 200, window: null } });
    const psp = withPspCircuit(fake, { callTimeoutMs: 20 });   // window = 3 × 20 ms
    await Promise.all(Array.from({ length: 10 }, (_, i) => psp.charge(charge(`pay_c${i}`)).catch(() => {})));
    expect(psp.circuit.state).toBe('open');
    const err = await psp.charge(charge('pay_c10')).catch((e) => e);
    expect(err.message).toMatch(/circuit open/);
  });

  it('the latency window applies only inside it', async () => {
    const now = Date.now();
    const fake = createFakePayFast({ latency: { ms: 5_000, window: [now - 10_000, now - 5_000] } });
    const started = Date.now();
    await fake.charge(charge('pay_w'));
    expect(Date.now() - started).toBeLessThan(500);
  });
});

