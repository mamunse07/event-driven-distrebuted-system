#!/usr/bin/env node
/**
 * Part 21.2 lab — what Redis does when memory is full (maxmemory 16 MB, ~1 KB product pages).
 *
 * The same Redis holds 50 hot product pages (read constantly), 20 000 cold pages written once, and
 * 200 rate-limit counters (touched now and then). Three eviction policies:
 *   allkeys-lru   evict the least recently used key, any key        (infrastructure/docker/compose.yaml)
 *   volatile-ttl  evict keys WITH a TTL, shortest remaining TTL first
 *   noeviction    refuse writes when full (OOM error)
 * Afterwards: how many hot pages, cold pages and limiter counters are still there, how many writes failed?
 *
 *   REDIS_URL=redis://127.0.0.1:6379 node labs/part-21/eviction-lab.js      (changes CONFIG of that Redis; restores it)
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis } from '@shopflow/cache';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const redis = createRedis({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', logger: quiet });
redis.start();
for (let i = 0; i < 100 && !redis.isReady; i += 1) await sleep(20);
const c = redis.client;
const before = await c.configGet(['maxmemory', 'maxmemory-policy']);
const page = 'x'.repeat(1_000);

const rows = [];
for (const policy of ['allkeys-lru', 'volatile-ttl', 'noeviction']) {
  await c.flushDb();
  await c.configSet({ maxmemory: '16mb', 'maxmemory-policy': policy });
  let failed = 0;
  const put = async (k, v, ttl) => { try { await c.set(k, v, { expiration: { type: 'PX', value: ttl } }); } catch { failed += 1; } };
  for (let i = 0; i < 50; i += 1) await put(`cache:product:hot${i}`, page, 300_000);
  for (let i = 0; i < 200; i += 1) await put(`rl:order:checkout:usr_${i}:1`, '3', 1_200_000);      // 2 windows of 10 min
  for (let i = 0; i < 20_000; i += 1) {
    await put(`cache:product:cold${i}`, page, 300_000);
    if (i % 100 === 0) {                                          // the hot pages and limiters keep being used
      for (let h = 0; h < 50; h += 1) await c.get(`cache:product:hot${h}`).catch(() => {});
      for (let r = 0; r < 200; r += 20) await c.get(`rl:order:checkout:usr_${r}:1`).catch(() => {});
    }
  }
  const count = async (pattern) => (await c.keys(pattern)).length;
  const info = await c.info('stats');
  rows.push({
    policy,
    'hot pages kept (of 50)': await count('cache:product:hot*'),
    'cold pages kept (of 20 000)': await count('cache:product:cold*'),
    'limiter counters kept (of 200)': await count('rl:*'),
    'evicted keys': Number(/evicted_keys:(\d+)/.exec(info)[1]),
    'failed writes': failed,
  });
  await c.configResetStat();
}
console.log('maxmemory 16 MB; 50 hot pages, 20 000 cold pages (~1 KB), 200 rate-limit counters');
console.table(rows);

await c.flushDb();
await c.configSet({ maxmemory: before.maxmemory, 'maxmemory-policy': before['maxmemory-policy'] });
await redis.stop();
