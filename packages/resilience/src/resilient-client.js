import { request, Agent } from 'undici';
import CircuitBreaker from 'opossum';
import { setTimeout as sleep } from 'node:timers/promises';
import { UpstreamError } from './upstream-error.js';
import { createBulkhead } from './bulkhead.js';
import { backoffDelay, retryAfterMs } from './backoff.js';
import { createRetryBudget } from './retry-budget.js';
import { TIMEOUT_HEADER } from './deadline.js';
import { assertWindowCoversCall } from './circuit.js';

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const MIN_USEFUL_ATTEMPT_MS = 20;

/**
 * One client per upstream service (Part 7; shared package since Part 25). Layers, outside → in:
 *
 *   deadline         — the caller's remaining time (context.deadline, Part 25.6) ∩ our own deadlineMs;
 *                      already expired → fail before touching the upstream or its circuit
 *   circuit breaker  — upstream known-bad? fail in microseconds, don't even queue
 *   bulkhead         — at most N concurrent calls to this upstream, short queue
 *   retry            — only idempotent requests, only retryable failures, jittered backoff,
 *                      AND only while the retry budget allows (Part 25.6)
 *   per-attempt timeout, sent to the upstream as x-timeout-ms (Part 25.6)
 *   undici Agent     — keep-alive connection pool (connections = maxConcurrent)
 */
export function createResilientClient({
  name,
  baseUrl,
  timeoutMs,
  deadlineMs,
  maxAttempts = 3,
  baseDelayMs = 50,
  maxDelayMs = 1_000,
  maxConcurrent = 20,
  maxQueue = 40,
  retryBudget = {},                   // options for createRetryBudget, or false to disable (labs only)
  breaker: breakerOptions = {},
  logger,
  random = Math.random,
}) {
  const agent = new Agent({
    connections: maxConcurrent,          // pool size per origin = bulkhead size
    keepAliveTimeout: 10_000,
    keepAliveMaxTimeout: 60_000,
    connect: { timeout: Math.min(timeoutMs, 1_000) },
  });
  const bulkhead = createBulkhead({ name, maxConcurrent, maxQueue });
  const budget = retryBudget === false ? null : createRetryBudget(retryBudget);
  const stats = {
    calls: 0, attempts: 0, retries: 0, timeouts: 0, circuitOpenRejections: 0, bulkheadRejections: 0,
    budgetExhausted: 0, deadlineExceededBeforeCall: 0,
  };

  async function attempt(req, attemptMs) {
    stats.attempts += 1;
    const signal = AbortSignal.timeout(attemptMs);
    let res;
    try {
      res = await request(new URL(req.path, baseUrl), {
        method: req.method,
        headers: { ...req.headers, [TIMEOUT_HEADER]: String(attemptMs) },   // the upstream's budget = this attempt's
        body: req.body,
        dispatcher: agent,
        signal,
      });
    } catch (err) {
      if (err.name === 'TimeoutError' || signal.aborted) {
        stats.timeouts += 1;
        // A timed-out POST may have been executed: retry ONLY if idempotent (decided by caller loop)
        throw new UpstreamError('UPSTREAM_TIMEOUT', `${name}: timed out`, { upstream: name, retryable: true });
      }
      const code = err.code ?? err.cause?.code;
      throw new UpstreamError('UPSTREAM_UNAVAILABLE', `${name}: ${code ?? err.message}`, {
        upstream: name,
        retryable: RETRYABLE_NETWORK_CODES.has(code),
      });
    }

    if (res.statusCode >= 500 || res.statusCode === 429) {
      await res.body.dump(); // ALWAYS consume or dump the body, or the pooled connection leaks
      throw new UpstreamError('UPSTREAM_ERROR', `${name} responded ${res.statusCode}`, {
        upstream: name,
        status: res.statusCode,
        retryable: RETRYABLE_STATUS.has(res.statusCode),
        retryAfterMs: retryAfterMs(res.headers['retry-after']),
      });
    }

    const text = await res.body.text();
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, headers: res.headers, body: isJson && text ? JSON.parse(text) : text };
  }

  async function withRetries(req, deadline) {
    const mayRetry = IDEMPOTENT_METHODS.has(req.method) || Boolean(req.headers['idempotency-key']);
    for (let n = 1; ; n += 1) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_USEFUL_ATTEMPT_MS) {
        throw new UpstreamError('UPSTREAM_TIMEOUT', `${name}: deadline exceeded`, { upstream: name });
      }
      try {
        return await attempt(req, Math.min(timeoutMs, remaining));
      } catch (err) {
        const canRetry = err instanceof UpstreamError && err.details.retryable && mayRetry && n < maxAttempts;
        if (!canRetry) throw err;
        const delay = Math.max(backoffDelay(n, { baseDelayMs, maxDelayMs, random }), err.details.retryAfterMs ?? 0);
        if (Date.now() + delay + MIN_USEFUL_ATTEMPT_MS > deadline) throw err; // no time left for another try
        if (budget && !budget.tryRetry()) {                                  // no load budget left (25.6)
          stats.budgetExhausted += 1;
          throw err;
        }
        stats.retries += 1;
        logger?.warn({ upstream: name, attempt: n, delayMs: delay, code: err.code }, 'retrying upstream call');
        await sleep(delay);
      }
    }
  }

  assertWindowCoversCall({ name, rollingCountTimeout: breakerOptions?.rollingCountTimeout ?? 10_000, callTimeoutMs: deadlineMs, factor: 2 });
  const breaker = new CircuitBreaker(
    (req, deadline) => bulkhead.run(() => withRetries(req, deadline), { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) }),
    {
      timeout: false,                      // timeouts are handled per attempt + deadline above
      errorThresholdPercentage: 50,        // open when ≥ 50% of calls in the window fail…
      volumeThreshold: 10,                 // …but only after at least 10 calls (no flapping at low traffic)
      rollingCountTimeout: 10_000,         // 10 s statistical window
      rollingCountBuckets: 10,
      resetTimeout: 5_000,                 // after 5 s: half-open, let ONE trial call through
      // Our own overload (bulkhead) is not evidence that the upstream is unhealthy
      errorFilter: (err) => err instanceof UpstreamError && err.code === 'BULKHEAD_FULL',
      ...breakerOptions,
    },
  );
  breaker.on('open', () => logger?.error({ upstream: name }, 'circuit opened'));
  breaker.on('halfOpen', () => logger?.warn({ upstream: name }, 'circuit half-open'));
  breaker.on('close', () => logger?.info({ upstream: name }, 'circuit closed'));

  return {
    stats,
    budget: () => budget?.snapshot() ?? null,
    get circuitState() {
      if (breaker.opened) return 'open';
      return breaker.halfOpen ? 'half-open' : 'closed';
    },

    /**
     * @param {{ method?: string, path: string, headers?: object, json?: unknown,
     *           context?: { requestId: string, correlationId: string, deadline?: number } }} req
     */
    async request({ method = 'GET', path, headers = {}, json, context }) {
      stats.calls += 1;
      const deadline = Math.min(Date.now() + deadlineMs, context?.deadline ?? Infinity);
      if (deadline - Date.now() < MIN_USEFUL_ATTEMPT_MS) {
        // The caller's caller has (almost) given up. Not the upstream's fault: never touches the circuit.
        stats.deadlineExceededBeforeCall += 1;
        throw new UpstreamError('DEADLINE_EXCEEDED', `${name}: no time left for the call`, { upstream: name });
      }
      budget?.recordRequest();
      const req = {
        method,
        path,
        body: json === undefined ? undefined : JSON.stringify(json),
        headers: {
          accept: 'application/json',
          ...(json === undefined ? {} : { 'content-type': 'application/json' }),
          ...(context ? { 'x-request-id': context.requestId, 'x-correlation-id': context.correlationId } : {}),
          ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
        },
      };
      try {
        return await breaker.fire(req, deadline);
      } catch (err) {
        if (err.code === 'EOPENBREAKER') {
          stats.circuitOpenRejections += 1;
          throw new UpstreamError('CIRCUIT_OPEN', `${name}: circuit open, failing fast`, { upstream: name });
        }
        if (err.code === 'BULKHEAD_FULL') stats.bulkheadRejections += 1;
        throw err;
      }
    },

    async close() {
      breaker.shutdown();
      await agent.close();
    },
  };
}
