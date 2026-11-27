// Part 29.7 — checkout at a CONSTANT arrival rate (below the knee), to compare the cost of tracing.
//   k6 run -e BASE_URL=http://127.0.0.1:3100 -e TOKENS_FILE=/tmp/tokens.json -e RATE=200 -e DURATION=20s load/k6/checkout-steady.js
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

const tokens = new SharedArray('tokens', () => JSON.parse(open(__ENV.TOKENS_FILE)));
const BASE = __ENV.BASE_URL ?? 'http://127.0.0.1:3100';
const body = JSON.stringify({
  currency: 'EUR', items: [{ sku: 'TSHIRT-RED-M', quantity: 1 }], paymentToken: 'tok_visa',
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
});
const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const uuidv4 = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;

export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate', rate: Number(__ENV.RATE ?? 200), timeUnit: '1s',
      duration: __ENV.DURATION ?? '20s', preAllocatedVUs: 100, maxVUs: 400,
    },
  },
  summaryTrendStats: ['p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const res = http.post(`${BASE}/orders`, body, {
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokens[Math.floor(Math.random() * tokens.length)]}`,
      'idempotency-key': uuidv4(),
    },
  });
  check(res, { accepted: (r) => r.status === 202 });
}
