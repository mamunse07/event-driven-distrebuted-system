#!/usr/bin/env node
/**
 * Part 38.12 lab — a CPU spike that does NOT show up as event-loop lag: auth-service's password hashing.
 *
 * argon2 (the `argon2` package, auth-service's parameters: 19 MiB, t=2, p=1) runs on libuv's THREAD POOL, not on
 * the event loop. A login storm (credential stuffing, or every app re-logging in after a token-key rotation)
 * fills that pool. Everything else that uses the pool waits behind the hashes: fs (reading a secret file, the
 * JWKS cache file), dns.lookup (every outgoing connection by host name — PostgreSQL, Redis, Kafka bootstrap),
 * crypto.pbkdf2/scrypt, zlib. The event loop stays fast, so `MAX_EVENT_LOOP_DELAY_MS` load shedding (Part 25)
 * never triggers, while a dns.lookup for the database takes seconds.
 *
 *   node labs/part-38/cpu-lab.js [--json out.json]
 * Phases: baseline (no logins) · storm of N concurrent logins, pool size 4 (Node's default) · the same storm with
 * the hashing BULKHEAD (at most 2 hashes at once, the rest queue in JS) · pool size via UV_THREADPOOL_SIZE=8.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const { values: opts } = parseArgs({ options: { json: { type: 'string' }, child: { type: 'string' }, storm: { type: 'string', default: '32' } } });

async function phase(mode, storm) {
  const { default: argon2 } = await import('argon2');
  const { lookup } = await import('node:dns/promises');
  const { readFile } = await import('node:fs/promises');
  const { monitorEventLoopDelay } = await import('node:perf_hooks');
  const { createBulkhead } = await import('@shopflow/resilience');
  const params = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };
  const bulkhead = createBulkhead({ name: 'password-hash', maxConcurrent: 2, maxQueue: 10_000 });
  const hash = (pw) => (mode === 'bulkhead' ? bulkhead.run(() => argon2.hash(pw, params)) : argon2.hash(pw, params));
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const probe = async (fn) => { const t = performance.now(); await fn(); return performance.now() - t; };
  const probes = { dns: [], fs: [] };
  let stop = false;
  const prober = (async () => {
    while (!stop) {
      probes.dns.push(await probe(() => lookup('localhost')));
      probes.fs.push(await probe(() => readFile(fileURLToPath(import.meta.url))));
      await new Promise((r) => { setTimeout(r, 20); });
    }
  })();
  const logins = [];
  const t0 = performance.now();
  if (storm > 0) {
    await Promise.all(Array.from({ length: storm }, async (_, i) => { const t = performance.now(); await hash(`pw-${i}`); logins.push(performance.now() - t); }));
  } else {
    await new Promise((r) => { setTimeout(r, 2_000); });
  }
  const wallMs = performance.now() - t0;
  stop = true;
  await prober;
  loop.disable();
  const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.floor(p * (s.length - 1))] ?? 0); };
  return {
    mode, pool: Number(process.env.UV_THREADPOOL_SIZE ?? 4), logins: storm, wallMs: Math.round(wallMs),
    loginP50Ms: pct(logins, 0.5), loginP99Ms: pct(logins, 0.99),
    dnsLookupP50Ms: pct(probes.dns, 0.5), dnsLookupP99Ms: pct(probes.dns, 0.99), fsReadP99Ms: pct(probes.fs, 0.99),
    eventLoopP99Ms: Math.round(loop.percentile(99) / 1e6),
  };
}

if (opts.child) {
  const [mode, storm] = opts.child.split(':');
  process.stdout.write(JSON.stringify(await phase(mode, Number(storm))));
  process.exit(0);
}

// every phase in a fresh process: UV_THREADPOOL_SIZE is read once, at the first use of the pool
const runs = [['baseline', 0, 4], ['storm', opts.storm, 4], ['bulkhead', opts.storm, 4], ['storm', opts.storm, 8]].map(([mode, storm, pool]) => {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', `${mode}:${storm}`], { env: { ...process.env, UV_THREADPOOL_SIZE: String(pool) }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
});
console.log('mode      pool logins  wall ms  login p50/p99 ms   dns.lookup p50/p99 ms  fs read p99 ms  event loop p99 ms');
for (const r of runs) {
  console.log(`${r.mode.padEnd(9)} ${String(r.pool).padStart(4)} ${String(r.logins).padStart(6)} ${String(r.wallMs).padStart(8)}  ${`${r.loginP50Ms}/${r.loginP99Ms}`.padStart(15)}  ${`${r.dnsLookupP50Ms}/${r.dnsLookupP99Ms}`.padStart(20)}  ${String(r.fsReadP99Ms).padStart(14)}  ${String(r.eventLoopP99Ms).padStart(17)}`);
}
if (opts.json) writeFileSync(opts.json, JSON.stringify(runs, null, 2));
