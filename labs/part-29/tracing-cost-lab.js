#!/usr/bin/env node
/**
 * Part 29.7 lab — what does tracing COST, and what does sampling save?
 *
 * The real order-service checkout (labs/part-25/serve-checkout.js: HTTP app, container, PostgreSQL), started
 * with `--import @shopflow/observability/register` in four modes, each under the same constant load
 * (k6, constant-arrival-rate, below the knee):
 *   1. no tracing (no OTLP endpoint)        2. 100 % of checkouts traced
 *   3. 10 % (parent-based ratio sampler)     4. 1 %
 * The spans go to a local OTLP/HTTP sink that only counts (so the collector's cost is not measured — only
 * what the SERVICE pays: CPU, latency, bytes on the wire). Mode 2a uses the SDK's default batching, to show
 * what it does under load: spans ended vs exported come from the service's own /metrics.
 *   RATE=200 DURATION=20s node labs/part-29/tracing-cost-lab.js
 */
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = new URL('../../', import.meta.url).pathname;
const K6 = process.env.K6_BIN ?? '/tmp/claude-0/k6dl/k6-v0.57.0-linux-amd64/k6';
const RATE = process.env.RATE ?? '200';
const DURATION = process.env.DURATION ?? '20s';
const TOKENS = '/tmp/claude-0/obs/lab29-tokens.json';
const CLK = Number(execFileSync('getconf', ['CLK_TCK']).toString());

// OTLP/HTTP sink: counts spans and bytes (the exporter sends JSON over HTTP)
const sink = { requests: 0, bytes: 0, spans: 0 };
const sinkServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const buf = Buffer.concat(chunks);
    sink.requests += 1; sink.bytes += buf.length;
    try {
      for (const rs of JSON.parse(buf).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) sink.spans += ss.spans?.length ?? 0;
    } catch { /* protobuf or garbage: bytes still count */ }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise((r) => { sinkServer.listen(4399, '127.0.0.1', r); });

// k6 runs ASYNCHRONOUSLY: a blocking execFileSync would stall this process — and the OTLP sink in it — for the
// whole run, so the service's exporter would back up and drop spans (the first version of this lab did exactly that).
const k6 = (args) => new Promise((resolve, reject) => {
  const p = spawn(K6, args, { cwd: ROOT, stdio: 'ignore' });
  p.on('exit', (code) => (code === 0 || code === 99 ? resolve() : reject(new Error(`k6 exited ${code}`))));
});
const cpuSeconds = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(f[11]) + Number(f[12])) / CLK; };

async function run(label, env) {
  const server = spawn(process.execPath, ['--import', '@shopflow/observability/register', 'labs/part-25/serve-checkout.js'], {
    cwd: ROOT, env: { ...process.env, PORT: '3150', TOKENS_FILE: TOKENS, OTEL_SERVICE_NAME: 'order-service', MAX_IN_FLIGHT: '512', METRICS_PORT: '9470', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => { server.stdout.on('data', (d) => { if (String(d).includes('order-service on')) r(); }); });
  // warm-up (JIT, pool, JWKS), not measured
  await k6(['run', '-q', '--no-summary', '-e', 'BASE_URL=http://127.0.0.1:3150', '-e', `TOKENS_FILE=${TOKENS}`, '-e', 'RATE=50', '-e', 'DURATION=5s', 'load/k6/checkout-steady.js']);
  await sleep(1_500);
  Object.assign(sink, { requests: 0, bytes: 0, spans: 0 });
  const cpu0 = cpuSeconds(server.pid);
  await k6(['run', '-q', '--summary-export', '/tmp/claude-0/obs/k6-summary.json', '-e', 'BASE_URL=http://127.0.0.1:3150',
    '-e', `TOKENS_FILE=${TOKENS}`, '-e', `RATE=${RATE}`, '-e', `DURATION=${DURATION}`, 'load/k6/checkout-steady.js']);
  const cpu = cpuSeconds(server.pid) - cpu0;
  await sleep(2_500);                                                // the last span batch
  const m = await (await fetch('http://127.0.0.1:9470/metrics')).text();
  const val = (re) => Number(m.match(re)?.[1] ?? 0);
  const spansEnded = val(/^tracing_spans_ended_total\{[^}]*\} (\S+)/m);
  const spansOut = val(/^tracing_spans_exported_total\{result="ok"[^}]*\} (\S+)/m);
  const s = JSON.parse(readFileSync('/tmp/claude-0/obs/k6-summary.json', 'utf8')).metrics;
  server.kill('SIGTERM');
  await new Promise((r) => { server.once('exit', r); });
  const reqs = s.http_reqs.count;
  const warm = 250;                                                  // warm-up: 50/s × 5 s (counted by the service, not by k6's summary)
  const ok = s.checks?.passes ?? 0;
  return {
    mode: label, checkouts: reqs, '202 Accepted': ok,
    'p50 ms': +s.http_req_duration['p(50)'].toFixed(1), 'p99 ms': +s.http_req_duration['p(99)'].toFixed(1),
    'CPU ms per checkout': +((cpu * 1000) / reqs).toFixed(2),
    'spans per checkout (ended)': +(spansEnded / (reqs + warm)).toFixed(1),
    'spans DROPPED': Math.max(0, spansEnded - spansOut), 'spans exported (whole run)': spansOut,
    'bytes per span (OTLP/JSON)': sink.spans ? Math.round(sink.bytes / sink.spans) : 0,
  };
}

const rows = [];
rows.push(await run('1. no tracing', {}));
rows.push(await run('2a. 100 %, SDK default batching', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4399', OTEL_TRACES_SAMPLER_ARG: '1',
  OTEL_BSP_MAX_QUEUE_SIZE: '2048', OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '512', OTEL_BSP_SCHEDULE_DELAY: '5000' }));
rows.push(await run('2b. 100 %, ShopFlow batching', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4399', OTEL_TRACES_SAMPLER_ARG: '1' }));
rows.push(await run('3. sampled 10 %', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4399', OTEL_TRACES_SAMPLER_ARG: '0.1' }));
rows.push(await run('4. sampled 1 %', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4399', OTEL_TRACES_SAMPLER_ARG: '0.01' }));
sinkServer.close();
rmSync(TOKENS, { force: true });
console.log(`order-service checkout (HTTP + PostgreSQL), ${RATE} checkouts/s for ${DURATION}, k6 constant arrival rate; spans → a counting OTLP sink`);
console.table(rows);
process.exit(0);
