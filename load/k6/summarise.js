#!/usr/bin/env node
/**
 * Turns a k6 `--out json=…` file into a table per time slice: offered load, accepted (202), shed (503),
 * deadline (504), client timeouts, and latency of the ACCEPTED requests — the view that shows the knee.
 *
 *   node load/k6/summarise.js run.json [sliceSeconds=10]
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const [file, sliceArg] = process.argv.slice(2);
const SLICE = Number(sliceArg ?? 10) * 1000;
const slices = new Map();
let t0 = null;
const slice = (time) => {
  const t = Date.parse(time);
  t0 ??= t;
  const k = Math.floor((t - t0) / SLICE);
  if (!slices.has(k)) slices.set(k, { sent: 0, dropped: 0, s202: 0, s503: 0, s504: 0, timeouts: 0, other: 0, ok: [] });
  return slices.get(k);
};
for await (const line of createInterface({ input: createReadStream(file) })) {
  if (!line.startsWith('{"metric"') || !line.includes('"type":"Point"')) continue;
  const { metric, data } = JSON.parse(line);
  if (metric === 'http_reqs') {
    const s = slice(data.time);
    s.sent += 1;
    const st = data.tags.status;
    if (st === '202') s.s202 += 1; else if (st === '503') s.s503 += 1; else if (st === '504') s.s504 += 1; else if (st === '0') s.timeouts += 1; else s.other += 1;
  } else if (metric === 'dropped_iterations') {
    slice(data.time).dropped += data.value;
  } else if (metric === 'http_req_duration' && data.tags.status === '202') {
    slice(data.time).ok.push(data.value);
  }
}
const p = (xs, q) => (xs.length ? Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))]) : '—');
const secs = SLICE / 1000;
console.table([...slices.entries()].sort(([a], [b]) => a - b).map(([k, s]) => ({
  's': `${k * secs}–${(k + 1) * secs}`,
  'offered/s': Math.round((s.sent + s.dropped) / secs),
  'accepted 202/s': Math.round(s.s202 / secs),
  'shed 503/s': Math.round(s.s503 / secs),
  '504/s': Math.round(s.s504 / secs),
  'timeouts/s': Math.round(s.timeouts / secs),
  'not sent (k6 out of VUs)/s': Math.round(s.dropped / secs),
  '202 p50 ms': p(s.ok, 0.5),
  '202 p99 ms': p(s.ok, 0.99),
})));
