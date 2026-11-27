/**
 * Part 36.5 — deprecations of a request SHAPE (not of a whole route: those live in the gateway's route table).
 * Every entry is also in docs/api/order-service.openapi.yaml (`x-shopflow-deprecations`); a test keeps both
 * equal, and `npm run check:api` fails the build once a sunset has passed and the entry is still here.
 *
 * Response headers on a request that uses the deprecated shape:
 *   Deprecation: @<epoch>                       RFC 9745 — since when
 *   Sunset: <HTTP-date>                         RFC 8594 — from when it stops working
 *   Link: <doc>; rel="deprecation"              RFC 9745 — what to do instead
 * The gateway counts responses that carry Deprecation, per route and client (Part 36.5): that count decides
 * whether the sunset can happen.
 */
export const DEPRECATIONS = Object.freeze({
  'order-without-expected-total': {
    since: new Date('2026-12-01T00:00:00Z'),
    sunset: new Date('2027-03-01T00:00:00Z'),     // first-party clients only: 90 days (ADR-033)
    doc: 'https://docs.shopflow.example/api/changes/2026-12-expected-total',
  },
});

export function markDeprecated(res, feature) {
  const d = DEPRECATIONS[feature];
  res.set('deprecation', `@${Math.floor(d.since.getTime() / 1000)}`);
  res.set('sunset', d.sunset.toUTCString());
  res.append('link', `<${d.doc}>; rel="deprecation"`);
}
