/**
 * Upcasting — the consumer-side half of a breaking change (Part 14.3).
 * A consumer that understands version N registers functions vK → vK+1; any older event is
 * lifted step by step to N before the handler sees it. The handler is written for ONE version.
 *
 *   const upcast = createUpcaster({ OrderConfirmed: { 1: (p) => ({ ...v2 shape }) } });
 *   handler(upcast(envelope))
 */
export function createUpcaster(chains) {
  return function upcast(envelope) {
    const type = envelope.eventType;
    const steps = chains[type];
    if (!steps) return envelope;
    let version = envelope.eventVersion ?? 1;
    let payload = envelope.payload;
    while (steps[version]) {
      payload = steps[version](payload, envelope);
      version += 1;
    }
    return { ...envelope, eventVersion: version, payload };
  };
}
