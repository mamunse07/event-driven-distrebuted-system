#!/usr/bin/env node
/**
 * Part 31.4 lab — resource limits and health checks, seen from inside Node.js.
 *
 *   1. what Node believes: heap limit, memory, CPUs — with and without --memory / --cpus
 *   2. memory over the limit: who kills the process, and what you see (a V8 error, or nothing)
 *   3. CPU quota: the same CPU work, and the event-loop stalls, at --cpus 0.5 / 1 / none
 *   4. health checks: duration of one probe, states starting → healthy → unhealthy, and what Docker does then
 *
 *   node labs/part-31/limits-lab.js
 */
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';

const IMAGE = process.env.IMAGE ?? 'shopflow/api-gateway:0.31.0';
const DOCKER0 = process.env.DOCKER0 ?? '172.17.0.1';
const node = (dockerArgs, script, extraNodeArgs = []) => {
  const r = spawnSync('docker', ['run', '--rm', ...dockerArgs, '--entrypoint', 'node', IMAGE, ...extraNodeArgs, '-e', script], { encoding: 'utf8', timeout: 120_000 });
  return { out: r.stdout.trim(), err: r.stderr.trim(), code: r.status };
};

// ---- 1. what Node sees
console.log('1. What Node.js sees inside the container');
const view = `const v8=require('v8'),os=require('os');console.log(JSON.stringify({
  heap: Math.round(v8.getHeapStatistics().heap_size_limit/2**20), constrained: Math.round((process.constrainedMemory?.()||0)/2**20),
  total: Math.round(os.totalmem()/2**20), cpus: os.availableParallelism()}))`;
const rows1 = [];
for (const [label, args] of [['no limits', []], ['--memory 2g', ['--memory', '2g']], ['--memory 512m', ['--memory', '512m']], ['--memory 256m', ['--memory', '256m']], ['--cpus 0.5', ['--cpus', '0.5']]]) {
  const v = JSON.parse(node(args, view).out);
  rows1.push({ container: label, 'V8 heap limit MB': v.heap, 'process.constrainedMemory() MB': v.constrained && v.constrained < v.total ? v.constrained : 'no limit', 'os.totalmem() MB': v.total, 'os.availableParallelism()': v.cpus });
}
console.table(rows1);

// ---- 2. memory over the limit
console.log('\n2. Allocate until something breaks (--memory 256m, no swap)');
const hog = `const keep=[];let mb=0;setInterval(()=>{for(let i=0;i<8;i++){keep.push(new Array(1e6/8).fill(mb));} mb+=8; if(mb%32===0) console.log('allocated ~'+mb+' MB (JS heap)');},5)`;
const rows2 = [];
for (const [label, nodeArgs] of [['default heap', []], ['--max-old-space-size=192', ['--max-old-space-size=192']]]) {
  const name = `lab31-oom-${rows2.length}`;
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  spawnSync('docker', ['run', '--name', name, '--memory', '256m', '--memory-swap', '256m', '--entrypoint', 'node', IMAGE, ...nodeArgs, '-e', hog], { encoding: 'utf8', timeout: 120_000 });
  const st = JSON.parse(spawnSync('docker', ['inspect', name], { encoding: 'utf8' }).stdout)[0].State;
  const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
  const lastAlloc = logs.stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  const fatal = (logs.stderr.match(/FATAL ERROR: [^\n]*/) ?? [''])[0];
  rows2.push({ node: label, 'exit code': st.ExitCode, OOMKilled: st.OOMKilled, 'last log line': lastAlloc, 'error written by the process': fatal ? fatal.slice(0, 60) : '(nothing)' });
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
console.table(rows2);

// ---- 3. CPU quota
// Request-sized work: 300 "requests" of ~10 ms CPU each, one every 15 ms (≈ 65 % of one core when unlimited).
// The iteration count is calibrated here, on the host, so every container gets exactly the same work.
const spin = (n) => { let x = 0; for (let i = 0; i < n; i += 1) x += Math.sqrt(i + x); return x; };
let ITER = 1e5;
for (;;) { const s = performance.now(); spin(ITER); const ms = performance.now() - s; if (ms > 10) { ITER = Math.round(ITER * 10 / ms); break; } ITER *= 2; }
console.log(`\n3. CPU quota: 300 requests of ~10 ms CPU each (spin(${ITER}) ≈ 10 ms on this host), arriving every 33 ms or 15 ms`);
const work = (every) => `const {performance:p}=require('perf_hooks');const spin=(n)=>{let x=0;for(let i=0;i<n;i++)x+=Math.sqrt(i+x);return x};
const lat=[];let i=0;const t0=p.now();const tick=()=>{const due=t0+i*${every};spin(${ITER});lat.push(p.now()-due);
 if(++i<300)setTimeout(tick,Math.max(0,t0+i*${every}-p.now()));else{lat.sort((a,b)=>a-b);const q=(f)=>Math.round(lat[Math.floor(f*(lat.length-1))]);
 console.log(JSON.stringify({p50:q(.5),p99:q(.99),max:Math.round(lat.at(-1))}))}};setTimeout(tick,0)`;
const rows3 = [];
for (const [every, load] of [[33, '0.3 core'], [15, '0.67 core']]) {
  for (const [label, args] of [['no limit', []], ['--cpus 1', ['--cpus', '1']], ['--cpus 0.5', ['--cpus', '0.5']]]) {
    const v = JSON.parse(node(args, work(every)).out);
    rows3.push({ 'offered load': load, container: label, 'latency p50 ms': v.p50, 'p99 ms': v.p99, 'max ms': v.max });
  }
}
console.table(rows3);

// ---- 4. health checks
console.log('\n4. HEALTHCHECK: one probe, and the states (interval 1 s for the lab; the image says 10 s)');
let healthy = true;
const fake = express().get('/health/ready', (req, res) => res.status(healthy ? 200 : 503).json({}));
const srv = await new Promise((r) => { const s = fake.listen(3903, DOCKER0, () => r(s)); });
const NAME = 'lab31-health';
spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
// a container whose own process just stays alive; its health check asks the fake (which we switch to 503)
spawnSync('docker', ['run', '-d', '--name', NAME, '--restart', 'unless-stopped', '--add-host', 'probe:host-gateway',
  '-e', 'HEALTHCHECK_URL=http://probe:3903/health/ready', '--health-interval', '1s', '--health-retries', '3', '--health-start-period', '1s',   // 0 would mean "inherit the image's 20 s" (and its 5 s start interval)
  
  '--entrypoint', 'node', IMAGE, '-e', 'setInterval(()=>{},1e6)'], { encoding: 'utf8' });
const t0 = Date.now();
const timeline = [];
let lastStatus = '';
const state = () => JSON.parse(spawnSync('docker', ['inspect', NAME], { encoding: 'utf8' }).stdout)[0];
while (Date.now() - t0 < 16_000) {
  const s = state();
  if (s.State.Health.Status !== lastStatus) { lastStatus = s.State.Health.Status; timeline.push({ t: +((Date.now() - t0) / 1000).toFixed(1), event: `health: ${lastStatus}`, 'container state': s.State.Status, restarts: s.RestartCount }); }
  if (healthy && Date.now() - t0 > 5_000) { healthy = false; timeline.push({ t: +((Date.now() - t0) / 1000).toFixed(1), event: 'the app starts answering 503', 'container state': s.State.Status, restarts: s.RestartCount }); }
  await sleep(200);
}
const final = state();
timeline.push({ t: +((Date.now() - t0) / 1000).toFixed(1), event: 'end of observation', 'container state': final.State.Status, restarts: final.RestartCount });
const probes = final.State.Health.Log.map((l) => new Date(l.End) - new Date(l.Start));
console.table(timeline);
console.log(`  one probe (\`node healthcheck.js\` in the container): median ${probes.sort((a, b) => a - b)[Math.floor(probes.length / 2)]} ms, max ${Math.max(...probes)} ms over the last ${probes.length} probes`);
spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
srv.close();
