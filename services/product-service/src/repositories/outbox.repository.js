/**
 * MongoDB outbox: written in the SAME transaction as the product change.
 * ⚠️ NOT PUBLISHED YET — known gap, ADR-017 / Part 17.7: the PostgreSQL publisher does not fit MongoDB
 * (no advisory locks, no BIGSERIAL); the planned design is a lease document + a counter-based seq.
 */
export function createOutboxRepository(db) {
  const outbox = db.collection('outbox');
  return {
    async add(messages, session) {
      if (messages.length === 0) return;
      await outbox.insertMany(messages.map((m) => ({
        _id: m.id,
        kind: m.kind,
        destination: m.destination,
        routingKey: m.routingKey,
        messageType: m.messageType,
        envelope: m.envelope,
        createdAt: new Date(),
      })), { session });
    },
  };
}
