import { validatePayload, versionsOf } from './registry.js';

/**
 * Part 38.18 — check an incoming payload against its contract BEFORE the handler runs (tolerant reader: extra
 * fields pass, unknown event types pass — the handler ignores them).
 *
 * Without it a malformed payload fails INSIDE the handler as a TypeError ("cannot read properties of
 * undefined (reading 'currency')"), which every ShopFlow consumer treats as TRANSIENT: retried in place,
 * then (retry topics) three tiers and the DLT as "retries-exhausted", or (blocking consumers: the saga)
 * redelivered forever with a stuck partition and no MessagesPoisoned alert. A broken contract is not
 * transient. With the guard it is poison at once, with the field named.
 *
 *   handle: withContractValidation(handle, { poison: (msg) => new PoisonMessageError(msg) })
 */
export function withContractValidation(handle, { poison }) {
  return async (envelope, meta) => {
    const type = envelope.eventType ?? envelope.messageType;
    const version = envelope.eventVersion ?? envelope.messageVersion ?? 1;
    if (versionsOf(type).length > 0) {
      const { valid, errors } = validatePayload(type, version, envelope.payload);
      if (!valid) throw poison(`${type} v${version} breaks its contract: ${errors.join('; ')}`);
    }
    return handle(envelope, meta);
  };
}
