#!/usr/bin/env node
/**
 * Appendix C — EventPass capacity model (the reference answer's first deliverable).
 * The brief's numbers in A; every derived number below is arithmetic on them, nothing measured.
 *   node capstone/eventpass/reference/capacity.js          a table
 *   node capstone/eventpass/reference/capacity.js --json   for tools/capstone-check.js
 */
export const A = {
  ticketsPerYear: 40_000_000,
  ticketsPerOrder: 2.5,
  peakDayShare: 0.02,              // the busiest day: 2 % of the year's tickets (a big on-sale Friday)
  // the largest on-sale: one stadium show
  onSaleSeats: 60_000,
  onSaleArrivals: 500_000,         // people who arrive in the first 10 minutes
  onSaleArrivalMinutes: 10,
  conversion: 0.5,                 // admitted shoppers who complete an order
  sellOutTargetMinutes: 20,        // the organiser accepts a sell-out over ≥ 20 min, not 2
  holdMinutesNormal: 10,
  holdMinutesOnSale: 4,
  queueStatusPollSeconds: 30,      // a waiting browser asks "where am I?" this often
  pspLatencySeconds: 2,            // the PSP's p99 for an authorisation (to be confirmed by contract)
  // entry at the stadium
  gateScans: 60_000,
  gatePeakShare: 0.4,              // 40 % of the crowd enters in the busiest 30 minutes
  gatePeakMinutes: 30,
  gateLanes: 40,
};

export function capacity(a = A) {
  const ordersPerYear = a.ticketsPerYear / a.ticketsPerOrder;
  const onSaleOrders = a.onSaleSeats / a.ticketsPerOrder;
  const ordersPerSecOnSale = onSaleOrders / (a.sellOutTargetMinutes * 60);
  const admitPerSec = ordersPerSecOnSale / a.conversion;
  const arrivalsPerSec = a.onSaleArrivals / (a.onSaleArrivalMinutes * 60);
  const seatsHeldNormal = admitPerSec * a.ticketsPerOrder * a.holdMinutesNormal * 60;      // Little's law
  const seatsHeldOnSale = admitPerSec * a.ticketsPerOrder * a.holdMinutesOnSale * 60;
  const r = (n, d = 1) => Number(n.toFixed(d));
  return {
    'orders/s, yearly average': r(ordersPerYear / (365 * 86_400), 2),
    'orders/s, busiest day average': r((ordersPerYear * a.peakDayShare) / 86_400, 1),
    'on-sale: arrivals/s into the waiting room': Math.round(arrivalsPerSec),
    'on-sale: queue-status reads/s (all waiting browsers)': Math.round(a.onSaleArrivals / a.queueStatusPollSeconds),
    'on-sale: orders/s to sell out in the target time': r(ordersPerSecOnSale, 1),
    'on-sale: shoppers admitted/s (orders ÷ conversion)': r(admitPerSec, 1),
    'on-sale: arrivals per admission slot (queue factor)': r(arrivalsPerSec / admitPerSec, 0),
    'seats held at once, 10-min hold (share of the stadium)': `${Math.round(seatsHeldNormal)} (${r((100 * seatsHeldNormal) / a.onSaleSeats, 0)} %)`,
    'seats held at once, 4-min on-sale hold (share)': `${Math.round(seatsHeldOnSale)} (${r((100 * seatsHeldOnSale) / a.onSaleSeats, 0)} %)`,
    'payments in flight at the PSP (orders/s × latency)': Math.ceil(ordersPerSecOnSale * a.pspLatencySeconds),
    'gate: scans/s at the busiest 30 min (whole stadium)': r((a.gateScans * a.gatePeakShare) / (a.gatePeakMinutes * 60), 1),
    'gate: seconds between scans per lane': r((a.gatePeakMinutes * 60 * a.gateLanes) / (a.gateScans * a.gatePeakShare), 1),
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const c = capacity();
  if (process.argv.includes('--json')) console.log(JSON.stringify(c, null, 2));
  else console.table(Object.fromEntries(Object.entries(c).map(([k, v]) => [k, { value: v }])));
}
