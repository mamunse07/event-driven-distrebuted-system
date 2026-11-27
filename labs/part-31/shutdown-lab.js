#!/usr/bin/env node
/**
 * Part 31.6 lab — `docker stop` while a request is in flight. Who is PID 1, does SIGTERM reach Node,
 * does readiness flip, does the request finish, how long does the stop take, how does the process end?
 *
 * The api-gateway container proxies GET /api/v1/products/slow to an upstream that answers after 12 s
 * (UPSTREAM_TIMEOUT_MS=20000, SHUTDOWN_DRAIN_MS=2000). 0.5 s after the request starts: docker stop -t <grace>.
 *
 *   node labs/part-31/shutdown-lab.js
 */
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';

const DOCKER0 = process.env.DOCKER0 ?? '172.17.0.1';
const NEW = process.env.GATEWAY_IMAGE ?? 'shopflow/api-gateway:0.31.0';
const OLD = process.env.OLD_GATEWAY_IMAGE ?? 'shopflow/api-gateway:0.29.0';        // built before the readiness fix
const DELAY_MS = 12_000;
const NAME = 'lab31-stop';

const upstream = express().get(/.*/, async (req, res) => { await sleep(DELAY_MS); res.json({ slow: true }); });
const up = await new Promise((r) => { const s = upstream.listen(3902, DOCKER0, () => r(s)); });

const gatewayEnv = {
  NODE_ENV: 'production', LOG_LEVEL: 'info', PORT: '8080', TRUST_PROXY_HOPS: '0',
  UPSTREAM_TIMEOUT_MS: '20000', SHUTDOWN_DRAIN_MS: '2000', SHUTDOWN_TIMEOUT_MS: '25000',
  JWT_ISSUER: 'http://auth-service:3001', JWT_AUDIENCE: 'shopflow-api', JWKS_URL: 'http://up:3902/jwks',
  ...Object.fromEntries(['AUTH', 'PRODUCT', 'SEARCH', 'ORDER', 'INVENTORY', 'PAYMENT'].map((u) => [`${u}_SERVICE_URL`, 'http://up:3902'])),
};
const bare = "require('http').createServer((q,s)=>setTimeout(()=>s.end('{\"slow\":true}'),12000)).listen(8080)";
const VARIANTS = [
  { name: '1 exec form (our image), docker stop default -t 10', image: NEW, grace: 10 },
  { name: '2 exec form, -t 30 (compose stop_grace_period)', image: NEW, grace: 30 },
  { name: '3 same, Part 30 image (readiness not flipped)', image: OLD, grace: 30 },
  { name: '4 shell: sh -c "echo … && node …"', image: NEW, grace: 30, entrypoint: 'sh', args: ['-c', 'echo starting gateway && node --import @shopflow/observability/register src/api.js'] },
  { name: '5 CMD ["npm", "start"]', image: NEW, grace: 30, entrypoint: 'npm', args: ['start'] },
  { name: '6 node, no SIGTERM handler, PID 1', image: NEW, grace: 10, entrypoint: 'node', args: ['-e', bare], readyPath: '/' },
  { name: '7 same with docker run --init (tini)', image: NEW, grace: 10, entrypoint: 'node', args: ['-e', bare], readyPath: '/', init: true },
];

const get = async (path, ms = 1_000) => {
  try { const r = await fetch(`http://127.0.0.1:18080${path}`, { signal: AbortSignal.timeout(ms) }); await r.arrayBuffer(); return r.status; } catch (e) { return e.name === 'TimeoutError' ? 'timeout' : 'refused'; }
};

const rows = [];
for (const v of VARIANTS) {
  spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
  const run = ['run', '-d', '--name', NAME, '-p', '18080:8080', '--add-host', 'up:host-gateway', ...(v.init ? ['--init'] : []),
    ...Object.entries(gatewayEnv).flatMap(([k, val]) => ['-e', `${k}=${val}`]), ...(v.entrypoint ? ['--entrypoint', v.entrypoint] : []), v.image, ...(v.args ?? [])];
  const started = spawnSync('docker', run, { encoding: 'utf8' });
  if (started.status !== 0) throw new Error(started.stderr);
  const readyPath = v.readyPath ?? '/health/ready';
  for (let i = 0; i < 100 && (await get(readyPath, 300)) !== 200; i += 1) await sleep(200);   // bare server: "/" takes 12 s → timeout
  if (v.readyPath) await sleep(1_000);
  const pid1 = spawnSync('docker', ['exec', NAME, 'sh', '-c', "tr '\\0' ' ' < /proc/1/cmdline | cut -c1-38"], { encoding: 'utf8' }).stdout.trim();

  const t0 = Date.now();
  const inflight = (async () => {
    try { const r = await fetch('http://127.0.0.1:18080/api/v1/products/slow', { signal: AbortSignal.timeout(40_000) }); await r.arrayBuffer(); return { result: r.status, at: (Date.now() - t0) / 1000 }; } catch (e) { return { result: e.cause?.code ?? e.name, at: (Date.now() - t0) / 1000 }; }
  })();
  await sleep(500);
  const stopStart = Date.now();
  const stopper = new Promise((r) => spawn('docker', ['stop', '-t', String(v.grace), NAME]).on('exit', () => r((Date.now() - stopStart) / 1000)));
  await sleep(300);
  const readyDuring = v.readyPath ? 'n/a' : await get('/health/ready', 500);
  const [req, stopS] = await Promise.all([inflight, stopper]);
  const state = JSON.parse(spawnSync('docker', ['inspect', NAME], { encoding: 'utf8' }).stdout)[0].State;
  const logs = spawnSync('docker', ['logs', NAME], { encoding: 'utf8' });
  const text = logs.stdout + logs.stderr;
  rows.push({
    variant: v.name,
    'PID 1': pid1,
    'ready 0.3 s after SIGTERM': readyDuring,
    'in-flight request': `${req.result} at ${req.at.toFixed(1)} s`,
    'docker stop took s': +stopS.toFixed(1),
    'exit code': state.ExitCode,
    'graceful (logged)': /shutdown complete/.test(text) ? 'yes' : /shutdown started/.test(text) ? 'started, not completed' : 'no',
  });
  spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
}
up.close();
console.log(`Upstream answers after ${DELAY_MS / 1000} s; docker stop sent 0.5 s after the request started.`);
console.table(rows);
