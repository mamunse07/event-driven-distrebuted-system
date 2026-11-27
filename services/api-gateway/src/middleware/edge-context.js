import { randomUUID } from 'node:crypto';
import { histogram, counter, LATENCY_BUCKETS } from '@shopflow/observability';

// Part 29.3: the edge's view — what customers experienced, per route id and upstream (bounded labels)
const edgeDuration = () => histogram({
  name: 'gateway_request_duration_seconds', help: 'Requests through the API gateway, by route id',
  labelNames: ['route', 'upstream', 'method', 'status_class'], buckets: LATENCY_BUCKETS,
});

// Part 36.5: who still uses what is deprecated. One counter for both kinds — a deprecated ROUTE (route table)
// and a deprecated request SHAPE (the service sets Deprecation itself) — because both end as a response header.
const deprecatedResponses = () => counter({
  name: 'gateway_deprecated_responses_total', help: 'Responses that carried a Deprecation header, by route and client',
  labelNames: ['route', 'client'],
});

const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Part 36.5 — `ShopFlow-Client: <name>/<version>` (our apps send it; documented in docs/api). Only KNOWN names
 * become a label (bounded: `web`, and `ios/<major>`, `android/<major>`); anything else is `other`,
 * no header is `unknown`. It is a hint for deprecation decisions, never an authorization input.
 */
// The web shop is ONE version at a time (it is deployed, not installed): `web`. Apps stay installed for years:
// name + major version, because "which app versions still use it" is the question a sunset needs answered.
const APP = /^(ios|android)\/(\d{1,3})(?:\.[0-9A-Za-z.-]{0,40})?$/;
export function clientLabel(value) {
  if (!value) return 'unknown';
  if (/^web\/[0-9A-Za-z.-]{1,40}$/.test(value)) return 'web';
  const m = APP.exec(value);
  return m ? `${m[1]}/${Number(m[2])}` : 'other';
}

/**
 * Part 22.4 — the edge is where a request ENTERS ShopFlow, so it is where its identity starts:
 *   x-request-id      new for every request; the client's own value is never trusted as ours
 *   x-correlation-id  = the request id (a new business flow starts here); services keep it on every
 *                       hop — HTTP, outbox envelopes, saga commands (Part 8)
 *   x-client-request-id  the client's value, if it looks safe, is kept for support ("my request abc…")
 * Then one access-log line per request: route id, upstream, status, duration, subject (never the token).
 */
export function edgeContext({ logger }) {
  return (req, res, next) => {
    const requestId = randomUUID();
    const client = req.get('x-request-id');
    req.edge = {
      requestId, correlationId: requestId, clientRequestId: SAFE_ID.test(client ?? '') ? client : undefined,
      client: clientLabel(req.get('shopflow-client')),
    };
    req.log = logger.child({ requestId });
    res.setHeader('x-request-id', requestId);
    res.setHeader('x-correlation-id', requestId);
    if (req.path.startsWith('/health/')) return next();

    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      edgeDuration().observe({
        route: req.edge.route?.id ?? 'unmatched', upstream: req.edge.route?.upstream ?? 'none',
        method: req.method, status_class: `${Math.floor(res.statusCode / 100)}xx`,
      }, ms / 1000);
      if (res.getHeader('deprecation')) deprecatedResponses().inc({ route: req.edge.route?.id ?? 'unmatched', client: req.edge.client });
      req.log[level]({
        method: req.method,
        route: req.edge.route?.id ?? 'unmatched',            // the route id, never the raw URL (ids, queries)
        upstream: req.edge.route?.upstream,
        status: res.statusCode,
        durationMs: Math.round(ms * 10) / 10,
        subject: req.principal?.subject,
        ip: req.ip,
        clientRequestId: req.edge.clientRequestId,
        client: req.edge.client,
        deprecated: res.getHeader('deprecation') ? true : undefined,
        rateLimited: res.statusCode === 429 || undefined,
      }, 'edge request');
    });
    next();
  };
}
