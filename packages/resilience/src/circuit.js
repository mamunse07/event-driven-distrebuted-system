import CircuitBreaker from 'opossum';

/**
 * A circuit breaker around any async dependency that is NOT plain HTTP through createResilientClient
 * (Part 25.2) — e.g. a PSP SDK. Same defaults as the HTTP client (Part 7.5).
 *
 *   const circuit = createCircuit({ name: 'payfast', isFailure: (err) => err instanceof PspUnavailableError });
 *   await circuit.run(() => psp.charge(...));      // open → throws onOpen() at once, no call made
 *
 * isFailure decides what counts against the dependency: a declined card or a validation error is
 * an ANSWER, not a sign the dependency is unhealthy.
 */
/**
 * Part 38.5: opossum counts a call in the window it STARTED (`fires`) and its failure in the window it FAILED.
 * A call that fails by timing out lands one timeout later. With PayFast at 15 s and a 10 s call timeout, the
 * failures arrived in a window that held almost no fires (every consumer slot was busy waiting), `fires` stayed
 * below volumeThreshold, and the circuit NEVER opened — 30 timeouts in a row in the lab. The window has to be
 * several call timeouts long, or a breaker cannot see slow failures at all.
 */
export function assertWindowCoversCall({ name, rollingCountTimeout, callTimeoutMs, factor = 3 }) {
  if (callTimeoutMs && rollingCountTimeout < factor * callTimeoutMs) {
    throw new Error(`${name}: circuit window ${rollingCountTimeout} ms < ${factor} × call timeout ${callTimeoutMs} ms — timeouts would never open it`);
  }
}

export function createCircuit({ name, isFailure = () => true, onOpen = () => new Error(`${name}: circuit open`), logger, callTimeoutMs, ...options }) {
  assertWindowCoversCall({ name, rollingCountTimeout: options.rollingCountTimeout ?? 10_000, callTimeoutMs });
  const breaker = new CircuitBreaker((fn) => fn(), {
    timeout: false,                    // the call itself has a timeout; the breaker only counts outcomes
    errorThresholdPercentage: 50,
    volumeThreshold: 10,
    rollingCountTimeout: 10_000,
    rollingCountBuckets: 10,
    resetTimeout: 5_000,
    errorFilter: (err) => !isFailure(err),       // filtered errors are passed through, not counted
    ...options,
  });
  const stats = { rejectedWhileOpen: 0 };
  const listeners = new Set();
  const emit = (state) => { for (const fn of listeners) Promise.resolve().then(() => fn(state)).catch((err) => logger?.error({ err: err.message }, 'circuit listener failed')); };
  breaker.on('open', () => { logger?.error({ dependency: name }, 'circuit opened'); emit('open'); });
  breaker.on('halfOpen', () => { logger?.warn({ dependency: name }, 'circuit half-open'); emit('half-open'); });
  breaker.on('close', () => { logger?.info({ dependency: name }, 'circuit closed'); emit('closed'); });

  return {
    stats,
    get state() { return breaker.opened ? 'open' : breaker.halfOpen ? 'half-open' : 'closed'; },
    async run(fn) {
      try {
        return await breaker.fire(fn);
      } catch (err) {
        if (err.code === 'EOPENBREAKER') { stats.rejectedWhileOpen += 1; throw onOpen(); }
        throw err;
      }
    },
    /** Part 26.6: react to state changes (e.g. pause a consumer). Returns an unsubscribe function. */
    onStateChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    shutdown: () => breaker.shutdown(),
  };
}
