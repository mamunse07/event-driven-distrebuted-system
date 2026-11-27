import { randomUUID } from 'node:crypto';
import { httpServerDuration } from '@shopflow/observability';

const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Request ID: unique per hop. Correlation ID: shared by every hop of one business flow.
 * Incoming values are accepted only if they look safe (log-injection protection).
 */
export function requestContext({ logger }) {
  return (req, res, next) => {
    const incomingRequestId = req.get('x-request-id');
    const incomingCorrelationId = req.get('x-correlation-id');
    const requestId = SAFE_ID.test(incomingRequestId ?? '') ? incomingRequestId : randomUUID();
    const correlationId = SAFE_ID.test(incomingCorrelationId ?? '') ? incomingCorrelationId : requestId;

    req.context = { requestId, correlationId };
    req.log = logger.child({ requestId, correlationId });
    res.set('x-request-id', requestId);
    res.set('x-correlation-id', correlationId);

    // Probes hit every few seconds; logging them only adds noise and cost.
    if (req.path.startsWith('/health/')) return next();

    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      // Part 29.3: route TEMPLATE and status CLASS only — bounded labels (an id in a label = a series per order)
      httpServerDuration().observe(
        { method: req.method, route: req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched', status_class: `${Math.floor(res.statusCode / 100)}xx` },
        durationMs / 1000,
      );
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      req.log[level]({
        method: req.method,
        route: req.route?.path ?? 'unmatched',   // route template, not raw URL (no IDs in metrics later)
        status: res.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
        userId: req.principal?.subject,
      }, 'request completed');
    });
    next();
  };
}
