#!/usr/bin/env node
/**
 * Part 21.4 lab — rate limiting on a real Redis.
 *
 *   A. BOUNDARY BURST. Limit 100 per 1 s window. A client sends 100 requests at 0.99 s and 100 more
 *      at 1.01 s (clock simulated). Fixed window vs sliding-window counter (@shopflow/cache).
 *   B. ATOMICITY. 200 concurrent requests, limit 50:
 *        1. GET count → compare → INCR      (check-then-act from the application)
 *        2. INCR → compare                 (atomic increment, fixed window)
 *        3. Lua sliding window             (@shopflow/cache)
 *   C. COST per check, and what happens when Redis is unreachable (fail-open vs fail-closed).
 *
 *   REDIS_URL=redis://127.0.0.1:6379 node labs/part-21/rate-limit-lab.js
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis, createRateLimiter } from '@shopflow/cache';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const redis = createRedis({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', logger: quiet });
redis.start();
for (let i = 0; i < 100 && !redis.isReady; i += 1) await sleep(20);
await redis.client.flushDb();
const c = redis.client;
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

// ---------------------------------------------------------------- A. boundary burst
let now = 1_000_000_000 + 990;                                   // 0.99 s into a 1 s window
async function fixedWindow(id, limit, windowMs) {
  const key = `fw:${id}:${Math.floor(now / windowMs)}`;
  const n = await c.incr(key);
  if (n === 1) await c.pExpire(key, windowMs);
  return n <= limit;
}
const sliding = createRateLimiter({ redis, name: 'lab-a', limit: 100, windowMs: 1_000, now: () => now });
const burst = async (fn) => (await Promise.all(Array.from({ length: 100 }, fn))).filter(Boolean).length;
const fwFirst = await burst(() => fixedWindow('a', 100, 1_000));
const swFirst = await burst(async () => (await sliding.consume('a')).allowed);
now += 20;                                                       // 1.01 s: a new fixed window has started
const fwSecond = await burst(() => fixedWindow('a', 100, 1_000));
const swSecond = await burst(async () => (await sliding.consume('a')).allowed);
console.log('A. Limit 100 / s; 100 requests at 0.99 s, 100 more at 1.01 s');
console.table([
  { algorithm: 'fixed window', 'allowed at 0.99 s': fwFirst, 'allowed at 1.01 s': fwSecond, 'allowed within 20 ms': fwFirst + fwSecond },
  { algorithm: 'sliding-window counter', 'allowed at 0.99 s': swFirst, 'allowed at 1.01 s': swSecond, 'allowed within 20 ms': swFirst + swSecond },
]);

// ---------------------------------------------------------------- B. atomicity
async function checkThenAct(id, limit) {
  const n = Number(await c.get(`cta:${id}`) ?? 0);
  if (n >= limit) return false;
  await c.incr(`cta:${id}`);
  return true;
}
async function incrFirst(id, limit) { return (await c.incr(`if:${id}`)) <= limit; }
const lua = createRateLimiter({ redis, name: 'lab-b', limit: 50, windowMs: 60_000 });
const storm = async (fn) => (await Promise.all(Array.from({ length: 200 }, fn))).filter(Boolean).length;
console.log('\nB. 200 concurrent requests, limit 50');
console.table([
  { implementation: '1. GET → compare → INCR (application)', allowed: await storm(() => checkThenAct('b', 50)) },
  { implementation: '2. INCR → compare (atomic, fixed window)', allowed: await storm(() => incrFirst('b', 50)) },
  { implementation: '3. Lua sliding window (@shopflow/cache)', allowed: await storm(async () => (await lua.consume('b')).allowed) },
]);

// ---------------------------------------------------------------- C. cost and outage
const cost = createRateLimiter({ redis, name: 'lab-c', limit: 1e9, windowMs: 60_000 });
const t = [];
for (let i = 0; i < 2_000; i += 1) { const s = performance.now(); await cost.consume(`u${i % 100}`); t.push(performance.now() - s); }
const dead = createRedis({ url: 'redis://127.0.0.1:1', logger: quiet });
dead.start();
await sleep(50);
const open = createRateLimiter({ redis: dead, name: 'x', limit: 10, windowMs: 1_000, failOpen: true });
const closed = createRateLimiter({ redis: dead, name: 'x', limit: 10, windowMs: 1_000, failOpen: false });
const tDead = [];
let openAllowed = 0;
let closedAllowed = 0;
for (let i = 0; i < 100; i += 1) {
  const s = performance.now();
  if ((await open.consume('u')).allowed) openAllowed += 1;
  tDead.push(performance.now() - s);
  if ((await closed.consume('u')).allowed) closedAllowed += 1;
}
console.log('\nC. Cost of one check, and Redis unreachable (100 requests, limit 10)');
console.table([
  { case: 'Redis up: one consume()', 'p50 ms': +pct(t, 0.5).toFixed(3), 'p99 ms': +pct(t, 0.99).toFixed(3), allowed: '' },
  { case: 'Redis down, fail-open', 'p50 ms': +pct(tDead, 0.5).toFixed(3), 'p99 ms': +pct(tDead, 0.99).toFixed(3), allowed: `${openAllowed} / 100` },
  { case: 'Redis down, fail-closed', 'p50 ms': '', 'p99 ms': '', allowed: `${closedAllowed} / 100` },
]);

await dead.stop();
await redis.client.flushDb();
await redis.stop();
