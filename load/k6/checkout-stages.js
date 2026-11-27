// Part 32.4 — checkout through the Kubernetes Ingress at a STAGED arrival rate (to watch the HPA react).
//   k6 run -e BASE_URL=http://192.0.2.2 -e TOKENS_FILE=/tmp/tokens.json -e STAGES='30s:20,3m:120,1m:20' load/k6/checkout-stages.js
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

const tokens = new SharedArray('tokens', () => JSON.parse(open(__ENV.TOKENS_FILE)));
const BASE = __ENV.BASE_URL ?? 'http://192.0.2.2';
const body = JSON.stringify({
  currency: 'EUR', items: [{ sku: 'MUG-BLUE', quantity: 1 }], paymentToken: 'tok_ok',
  shippingAddress: { recipientName: 'Kim Lee', line1: 'Main St 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
});
const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const uuidv4 = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
// "30s:20,3m:120" → ramp to 20/s in 30 s, then to 120/s in 3 m (k6 ramps linearly between targets)
const stages = (__ENV.STAGES ?? '30s:20,3m:120,1m:20').split(',').map((s) => { const [duration, target] = s.split(':'); return { duration, target: Number(target) }; });

export const options = {
  scenarios: {
    staged: { executor: 'ramping-arrival-rate', startRate: stages[0].target, timeUnit: '1s', preAllocatedVUs: 50, maxVUs: 600, stages },
  },
  summaryTrendStats: ['p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const res = http.post(`${BASE}/api/v1/orders`, body, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[Math.floor(Math.random() * tokens.length)]}`, 'idempotency-key': uuidv4() },
    timeout: '10s',
  });
  check(res, { accepted: (r) => r.status === 202 });
}
