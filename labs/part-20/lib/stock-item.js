/**
 * Part 20 — an EVENT-SOURCED stock item, for the labs. Same business rules as inventory-service's
 * state-based StockItem (Part 6): reserved ≤ onHand, idempotent reserve, commit lowers onHand.
 *
 *   decide(state, command) → events      rules live here; may throw
 *   apply(state, event)    → state       no rules, never throws: a past event is a fact, even if
 *                                        today's rules would forbid it (replay must always work)
 */
export class StockRuleError extends Error {
  constructor(code, message) { super(message); this.name = 'StockRuleError'; this.code = code; }
}

export const initialState = (sku) => ({ sku, onHand: 0, reservations: {}, version: 0 });
const reserved = (s) => Object.values(s.reservations).reduce((a, q) => a + q, 0);

export function apply(state, event) {
  const s = { ...state, reservations: { ...state.reservations }, version: event.version ?? state.version + 1 };
  const d = event.data;
  switch (event.type) {
    case 'StockReceived': s.onHand += d.quantity; break;
    case 'StockAdjusted': s.onHand += d.delta; break;
    case 'StockReserved': s.reservations[d.orderId] = d.quantity; break;
    case 'ReservationReleased': delete s.reservations[d.orderId]; break;
    case 'ReservationCommitted': s.onHand -= s.reservations[d.orderId] ?? 0; delete s.reservations[d.orderId]; break;
    default: break;                                    // unknown event types are skipped, never fatal
  }
  return s;
}

export const fold = (events, from) => events.reduce(apply, from);

export function decide(state, command) {
  const c = command;
  switch (c.type) {
    case 'Receive':
      if (!Number.isInteger(c.quantity) || c.quantity <= 0) throw new StockRuleError('INVALID_QUANTITY', 'quantity > 0');
      return [{ type: 'StockReceived', data: { quantity: c.quantity } }];
    case 'Adjust':
      if (state.onHand + c.delta < reserved(state)) throw new StockRuleError('ADJUSTMENT_BELOW_RESERVED', 'below reserved');
      return [{ type: 'StockAdjusted', schemaVersion: 2, data: { delta: c.delta, reason: c.reason } }];
    case 'Reserve': {
      const existing = state.reservations[c.orderId];
      if (existing === c.quantity) return [];                                   // idempotent
      if (existing !== undefined) throw new StockRuleError('RESERVATION_CONFLICT', 'different quantity');
      if (state.onHand - reserved(state) < c.quantity) throw new StockRuleError('INSUFFICIENT_STOCK', 'not enough');
      return [{ type: 'StockReserved', data: { orderId: c.orderId, quantity: c.quantity } }];
    }
    case 'Release':
      return state.reservations[c.orderId] === undefined ? [] : [{ type: 'ReservationReleased', data: { orderId: c.orderId } }];
    case 'Commit':
      if (state.reservations[c.orderId] === undefined) throw new StockRuleError('RESERVATION_NOT_FOUND', 'nothing to commit');
      return [{ type: 'ReservationCommitted', data: { orderId: c.orderId } }];
    default:
      throw new Error(`unknown command ${c.type}`);
  }
}

/**
 * The command handler: load → fold → decide → append(expected version), retried on conflict.
 * With `snapshots`, starts from the latest snapshot whose schema matches and loads only the tail.
 */
export function createStockCommandHandler(store, { maxAttempts = 10, snapshotEvery = 0, snapshotSchema = 1 } = {}) {
  async function loadState(sku) {
    const streamId = `stock-${sku}`;
    let state = initialState(sku);
    if (snapshotEvery) {
      const snap = await store.loadSnapshot(streamId);
      if (snap && snap.schemaVersion === snapshotSchema) state = snap.state;  // stale snapshot schema → ignore, full replay
    }
    return fold(await store.load(streamId, { fromVersion: state.version + 1 }), state);
  }
  return {
    loadState,
    async handle(sku, command) {
      const streamId = `stock-${sku}`;
      for (let attempt = 1; ; attempt += 1) {
        const state = await loadState(sku);
        const events = decide(state, command);
        try {
          const version = await store.append(streamId, state.version, events);
          if (snapshotEvery && Math.floor(version / snapshotEvery) > Math.floor(state.version / snapshotEvery)) {
            await store.saveSnapshot(streamId, version, snapshotSchema,
              fold(events.map((e, i) => ({ ...e, version: state.version + i + 1 })), state));
          }
          return { version, events, attempts: attempt };
        } catch (err) {
          if (err.name !== 'ConcurrencyError' || attempt >= maxAttempts) throw err;
        }
      }
    },
  };
}
