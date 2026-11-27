#!/usr/bin/env node
/**
 * Part 33 lab — a stand-in for product-service's GET /internal/prices (Part 23.5), with switchable faults.
 *
 *   HOST / PORT        where to listen (in a meshed pod: 127.0.0.1 — only the sidecar can reach it)
 *   POD_NAME / TRACK   reported in every answer, so the caller sees WHICH pod served it (stable / canary)
 *   FAIL_RATE          share of requests answered 503 (0..1); DELAY_MS added latency
 *
 *   POST /admin/mode  {"failRate":1,"delayMs":0}   change the fault at runtime (lab driver, via kubectl exec)
 *   GET  /admin/stats[?reset=1]                    requests seen, by status
 */
import http from 'node:http';

const POD = process.env.POD_NAME ?? 'local';
const TRACK = process.env.TRACK ?? 'stable';
const mode = { failRate: Number(process.env.FAIL_RATE ?? 0), delayMs: Number(process.env.DELAY_MS ?? 0) };
let stats = { requests: 0, byStatus: {} };

const send = (res, status, body) => {
  stats.byStatus[status] = (stats.byStatus[status] ?? 0) + 1;
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') return res.writeHead(200).end('ok');
  if (url.pathname === '/admin/stats') {
    const out = { pod: POD, track: TRACK, mode, ...stats };
    if (url.searchParams.get('reset') === '1') stats = { requests: 0, byStatus: {} };
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  }
  if (url.pathname === '/admin/mode' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    Object.assign(mode, JSON.parse(raw || '{}'));
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(mode));
  }
  if (url.pathname !== '/internal/prices') return send(res, 404, { error: 'not found' });

  stats.requests += 1;
  // the caller's identity as the sidecar saw it (x-forwarded-client-cert, set by Envoy — clients cannot forge it)
  const caller = /URI=([^;,]+)/.exec(req.headers['x-forwarded-client-cert'] ?? '')?.[1] ?? null;
  if (mode.delayMs > 0) await new Promise((r) => setTimeout(r, mode.delayMs));
  if (Math.random() < mode.failRate) return send(res, 503, { error: 'injected failure', servedBy: { pod: POD, track: TRACK, caller } });
  const skus = (url.searchParams.get('skus') ?? 'SKU-1').split(',');
  return send(res, 200, {
    data: skus.map((sku) => ({ sku, name: `Product ${sku}`, priceMinor: 1999, currency: 'EUR' })),
    servedBy: { pod: POD, track: TRACK, caller },
  });
});
server.keepAliveTimeout = 65_000;
server.listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? '0.0.0.0');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
