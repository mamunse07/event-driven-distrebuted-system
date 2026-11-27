/**
 * Outbox WRITER — the producer side (Parts 5–16 had three identical copies in the services;
 * extracted here in Part 17, rule of three). Always called inside the caller's transaction, so
 * the message commits or rolls back with the state change that caused it.
 * Rows are inserted in array order → consecutive seq values → published in that order.
 */
import { stampTraceparent } from '@shopflow/observability';

const SYSTEM = { command: 'rabbitmq', event: 'kafka' };

/*
 * Part 29.6: the envelope gets the CURRENT trace context (traceparent) here, at creation — not at publish
 * time in the worker. The consumer then continues the checkout's trace, across the outbox delay.
 */
export function createPgOutbox() {
  return {
    async add(tx, messages) {
      for (const m of messages) {
        await tx.query(
          `INSERT INTO outbox (id, kind, destination, routing_key, message_type, envelope)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [m.id, m.kind, m.destination, m.routingKey, m.messageType, stampTraceparent(m.envelope, { system: SYSTEM[m.kind], destination: m.destination })],
        );
      }
    },
  };
}
