import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * Load shedding (Part 25.3) — refuse work we cannot finish in time, cheaply and early, instead of
 * accepting everything and finishing nothing in time (congestion collapse, Part 25 lab C).
 *
 * Two signals, either one sheds:
 *   1. in-flight requests ≥ maxInFlight      — Little's law: maxInFlight ≈ throughput × target latency.
 *                                              Optional keyOf(req): separate limits per key (the gateway
 *                                              limits each UPSTREAM separately).
 *   2. event-loop delay p99 ≥ maxEventLoopDelayMs — the process is CPU-saturated: every queued request
 *                                              is already late.
 *
 * A shed request costs microseconds and gets 503 + Retry-After, so well-behaved clients back off.
 * Health checks are never shed: an overloaded pod is busy, not dead (restarting it makes things worse).
 */
export function loadShedder({
  maxInFlight,
  maxEventLoopDelayMs = null,
  retryAfterS = 1,
  keyOf = () => '*',
  exempt = (req) => req.path.startsWith('/health/'),
  sampleMs = 500,
  title = 'OVERLOADED',
} = {}) {
  if (!(maxInFlight >= 1)) throw new Error('loadShedder: maxInFlight must be ≥ 1');
  const inFlight = new Map();
  const stats = { accepted: 0, shedConcurrency: 0, shedEventLoop: 0, maxInFlightSeen: 0, eventLoopDelayMs: 0 };

  let histogram = null;
  let timer = null;
  if (maxEventLoopDelayMs !== null) {
    histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    timer = setInterval(() => {
      stats.eventLoopDelayMs = Math.round(histogram.percentile(99) / 1e6);
      histogram.reset();
    }, sampleMs);
    timer.unref();
  }

  const reject = (req, res, reason) => {
    res.status(503).set('retry-after', String(retryAfterS)).type('application/problem+json').json({
      type: 'about:blank', title, status: 503, detail: `shedding load (${reason})`, requestId: req.context?.requestId ?? req.edge?.requestId,
    });
  };

  function middleware(req, res, next) {
    if (exempt(req)) return next();
    if (histogram && stats.eventLoopDelayMs >= maxEventLoopDelayMs) {
      stats.shedEventLoop += 1;
      return reject(req, res, `event loop delay ${stats.eventLoopDelayMs} ms`);
    }
    const key = keyOf(req);
    const n = inFlight.get(key) ?? 0;
    if (n >= maxInFlight) {
      stats.shedConcurrency += 1;
      return reject(req, res, `${n} requests in flight${key === '*' ? '' : ` to ${key}`}`);
    }
    inFlight.set(key, n + 1);
    stats.accepted += 1;
    stats.maxInFlightSeen = Math.max(stats.maxInFlightSeen, n + 1);
    let released = false;
    const release = () => { if (!released) { released = true; inFlight.set(key, inFlight.get(key) - 1); } };
    res.on('finish', release);
    // 'close' also fires when the client disconnects early. The handler may still be running then, so
    // the count is briefly too low; the alternative (never releasing) leaks a slot per disconnect.
    // Handlers that respect req.deadlineSignal stop soon after anyway.
    res.on('close', release);
    return next();
  }

  middleware.stats = () => ({ ...stats, inFlight: Object.fromEntries(inFlight) });
  middleware.close = () => { clearInterval(timer); histogram?.disable(); };
  return middleware;
}
