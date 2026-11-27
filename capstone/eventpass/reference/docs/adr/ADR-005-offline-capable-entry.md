# ADR-005: Entry works offline — signed, rotating tickets validated at the gate, synchronised afterwards

- **Status:** Accepted — Appendix C (EventPass reference answer)
- **Deciders:** access
- **Related:** `../../capacity.js`, ShopFlow Part 26 (time), ShopFlow Part 18 (idempotency)

## Context

At the busiest 30 minutes of a stadium entry, 24 000 people pass 40 lanes: 13.3 scans/s, one every 3 s per lane.
Stadium networks fail exactly then. A scan that waits for a server is a queue outside the gate; a scan that trusts a
screenshot is a copied ticket.

## Decision

1. **Tickets are signed** (Ed25519, access-service's key; the public key is on every scanner) and the barcode
   **rotates** every 15 s (a TOTP-like code from a per-ticket secret delivered to the app), so a screenshot expires.
2. **Scanners validate locally** (signature, event, gate, rotation window ± 1 step for clock skew) and keep a local
   list of scanned ticket ids; they sync scans to access-service whenever the network allows, at least every 30 s.
3. **Conflicts:** the same ticket scanned at two gates while offline — first scan by scanner timestamp wins; the second
   is recorded as a duplicate and alerts stewards when the sync arrives. Accepted: a duplicate may enter once.
4. **Revocations** (refunds, resale) reach scanners as a signed deny list at each sync and before the doors open.

## Alternatives considered

- **Online validation only:** simplest; a network failure stops the entry.
- **Static QR codes:** offline-friendly, copyable.

## Consequences

- Entry continues through a network outage; the cost is a bounded window for duplicates.
- Scanner clocks matter: they are synchronised before doors open, and the rotation window tolerates ± 15 s.

## Revisit when

- Duplicate entries above 0.1 % of scans at an event → shorter sync interval or online checks at busy gates.
- Scanner clock skew above 15 s on more than 1 % of devices → widen the window or re-sync more often.
