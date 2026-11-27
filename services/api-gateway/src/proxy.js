import http from 'node:http';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { TIMEOUT_HEADER } from '@shopflow/resilience';
import { problem } from './middleware/problem.js';

/**
 * Part 22.1 — one proxy per route (each route has its own timeout), one keep-alive agent per
 * UPSTREAM: connections are reused (no TCP/TLS handshake per request), and maxSockets caps how many
 * requests the gateway sends to ONE service at once — a flood is queued here, not inside the service.
 * (Node pools per origin anyway, so a hanging service cannot take another service's sockets; the
 * lab showed that. Part 25: the queue in front of those sockets is bounded by the per-upstream load
 * shedder in app.js — UPSTREAM_MAX_IN_FLIGHT − maxSockets requests may wait, the rest get 503.)
 *
 * Part 25.6: the edge is where a deadline is BORN. Every upstream gets x-timeout-ms = this route's
 * timeout minus a small margin, so the service gives up (and answers) just before we would; a value
 * the client sent is overwritten — a client cannot buy a longer budget.
 *
 * Headers to the upstream:
 *   x-request-id / x-correlation-id   from the edge (22.4)
 *   x-forwarded-for / -proto / -host  appended (xfwd), so services log the real client
 *   authorization                     forwarded unchanged — services verify it again (22.2)
 * The request BODY is streamed, never parsed (the PayFast HMAC covers the raw bytes, Part 18).
 */
export const DEADLINE_MARGIN_MS = 100;

export function createProxies({ routes, upstreams, defaultTimeoutMs, maxSocketsPerUpstream = 200, logger }) {
  const agents = Object.fromEntries(Object.keys(upstreams)
    .map((name) => [name, new http.Agent({ keepAlive: true, maxSockets: maxSocketsPerUpstream, maxFreeSockets: 32 })]));

  const byRoute = new Map();
  for (const route of routes) {
    const target = upstreams[route.upstream];
    if (!target) throw new Error(`route ${route.id}: unknown upstream "${route.upstream}"`);
    byRoute.set(route.id, createProxyMiddleware({
      target,
      agent: agents[route.upstream],
      changeOrigin: true,
      xfwd: true,
      proxyTimeout: route.timeoutMs ?? defaultTimeoutMs,
      pathRewrite: (path) => route.rewrite(path),
      logger: { info() {}, warn() {}, error() {} },                    // the edge access log covers it
      on: {
        proxyReq: (proxyReq, req) => {
          proxyReq.setHeader('x-request-id', req.edge.requestId);
          proxyReq.setHeader('x-correlation-id', req.edge.correlationId);
          proxyReq.setHeader(TIMEOUT_HEADER, String(Math.max(1, (route.timeoutMs ?? defaultTimeoutMs) - DEADLINE_MARGIN_MS)));
          proxyReq.on('timeout', () => { req.edge.timedOut = true; });
        },
        // Part 36.4: both layers' rate-limit policies reach the client. http-proxy copies the upstream's
        // headers over ours; for the two draft-11 LIST fields we merge instead (ours first). The deprecated
        // single-value RateLimit-Limit/-Remaining/-Reset keep the old behaviour: the upstream's win.
        proxyRes: (proxyRes, req, res) => {
          for (const name of ['ratelimit-policy', 'ratelimit']) {
            const ours = res.getHeader(name);
            const theirs = proxyRes.headers[name];
            if (ours && theirs) proxyRes.headers[name] = `${ours}, ${theirs}`;
          }
        },
        error: (err, req, res) => {
          if (req.edge?.timedOut) return problem(res, 504, 'UPSTREAM_TIMEOUT', `${route.upstream} did not answer within ${route.timeoutMs ?? defaultTimeoutMs} ms`);
          req.log?.warn({ err: err.code ?? err.message, upstream: route.upstream }, 'upstream unreachable');
          return problem(res, 502, 'UPSTREAM_UNAVAILABLE', `${route.upstream} is unavailable`, { 'retry-after': '2' });
        },
      },
    }));
  }
  return {
    forward: (req, res, next) => byRoute.get(req.edge.route.id)(req, res, next),
    close: () => { for (const a of Object.values(agents)) a.destroy(); },
  };
}
