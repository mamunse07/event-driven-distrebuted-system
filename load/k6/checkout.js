// Part 25 — checkout under a RISING arrival rate (open model). Where is the knee, and what happens past it?
//
//   k6 run -e BASE_URL=http://127.0.0.1:3100 -e TOKENS_FILE=/tmp/tokens.json load/k6/checkout.js
//
// ramping-arrival-rate starts iterations on a schedule, whether or not earlier ones have finished:
// the server cannot slow the test down (no coordinated omission). preAllocatedVUs/maxVUs must cover
// rate × latency, or k6 warns that it could not keep the rate ("dropped_iterations").
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

const tokens = new SharedArray('tokens', () => JSON.parse(open(__ENV.TOKENS_FILE)));
const BASE = __ENV.BASE_URL ?? 'http://127.0.0.1:3100';
const body = JSON.stringify({
  currency: 'EUR', items: [{ sku: 'TSHIRT-RED-M', quantity: 1 }], paymentToken: 'tok_visa',
  shippingAddress: { recipientName: 'A B', line1: 'Street 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE' },
});

// UUID v4 without a remote import (the k6-utils jslib needs network access at start-up)
const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const uuidv4 = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;

export const options = {
  scenarios: {
    checkout: {
      executor: 'ramping-arrival-rate',
      startRate: 50, timeUnit: '1s', preAllocatedVUs: 200, maxVUs: 1500,
      stages: [
        { target: 50, duration: '10s' },          // warm-up
        { target: 900, duration: '40s' },         // ramp far past capacity
        { target: 900, duration: '10s' },         // hold the overload
      ],
    },
  },
  thresholds: {
    // what "healthy under overload" means for ShopFlow: accepted checkouts stay fast…
    'http_req_duration{status:202}': ['p(99)<1000'],
    // …and refusals are cheap
    'http_req_duration{status:503}': ['p(99)<100'],
  },
};

export default function () {
  const res = http.post(`${BASE}/orders`, body, {
    timeout: '2s',                                                    // the gateway's checkout timeout
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokens[Math.floor(Math.random() * tokens.length)]}`,
      'idempotency-key': uuidv4(),
      'x-timeout-ms': '1900',                                          // what the gateway sends (Part 25.6)
    },
    tags: { name: 'POST /orders' },
  });
  check(res, { 'accepted or shed': (r) => r.status === 202 || r.status === 503 });
}
