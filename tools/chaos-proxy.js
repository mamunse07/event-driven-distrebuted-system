#!/usr/bin/env node
/**
 * chaos-proxy — a tiny Toxiproxy-style HTTP proxy for failure labs and tests.
 *
 *   client ──▶ chaos-proxy ──▶ real service
 *               │ latency, jitter, error status, failFirst, connection reset, blackhole
 *
 * Programmatic:  const p = await startChaosProxy({ port, target }); p.set({ latencyMs: 500 });
 * CLI:           node tools/chaos-proxy.js --listen 4002 --target http://localhost:3002
 *                curl -X POST localhost:4002/__chaos -d '{"latencyMs":800}' -H 'content-type: application/json'
 */
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const DEFAULTS = {
  latencyMs: 0,
  jitterMs: 0,
  errorStatus: 503,
  failFirst: 0,          // the next N requests fail with errorStatus (deterministic)
  alwaysFail: false,     // every request fails with errorStatus
  resetConnections: false, // destroy the socket — client sees ECONNRESET / "other side closed"
  blackhole: false,      // accept and never answer — client must time out
};

export async function startChaosProxy({ port = 0, target, random = Math.random }) {
  let config = { ...DEFAULTS };
  const stats = { requests: 0, inFlight: 0, maxInFlight: 0, lastHeaders: null };

  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/__chaos')) return admin(req, res);

    stats.requests += 1;
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    stats.lastHeaders = req.headers;
    res.on('close', () => { stats.inFlight -= 1; });

    const delay = config.latencyMs + Math.round(random() * config.jitterMs);
    if (delay > 0) await sleep(delay);

    if (config.blackhole) return;                       // never respond
    if (config.resetConnections) return req.socket.destroy();
    if (config.alwaysFail || config.failFirst > 0) {
      if (config.failFirst > 0) config.failFirst -= 1;
      res.writeHead(config.errorStatus, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ title: 'CHAOS', status: config.errorStatus }));
    }

    const upstream = http.request(new URL(req.url, target), { method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => req.socket.destroy());
    req.pipe(upstream);
  });

  async function admin(req, res) {
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      config = { ...config, ...JSON.parse(raw || '{}') };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ config, stats: { ...stats, lastHeaders: undefined } }));
  }

  await new Promise((resolve) => server.listen(port, resolve));
  return {
    url: `http://localhost:${server.address().port}`,
    stats,
    set(partial) { config = { ...config, ...partial }; },
    reset() {
      config = { ...DEFAULTS };
      Object.assign(stats, { requests: 0, inFlight: 0, maxInFlight: 0, lastHeaders: null });
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

// CLI mode
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name) => process.argv[process.argv.indexOf(`--${name}`) + 1];
  const proxy = await startChaosProxy({ port: Number(arg('listen')), target: arg('target') });
  console.log(`chaos-proxy ${proxy.url} → ${arg('target')}  (POST ${proxy.url}/__chaos to inject failures)`);
}
