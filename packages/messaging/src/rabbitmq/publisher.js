import { messageIdOf, messageTypeOf } from '../envelope.js';
import { trackReturns, publishConfirmed, UnroutableMessageError } from './confirm.js';

export { UnroutableMessageError };

export class BrokerUnavailableError extends Error {
  constructor(message = 'rabbitmq is not connected') { super(message); this.name = 'BrokerUnavailableError'; }
}

/**
 * Publisher with PUBLISHER CONFIRMS on a confirm channel:
 * publish() resolves only after the broker has taken responsibility for the message
 * (written to a quorum of replicas for quorum queues). mandatory=true makes unroutable
 * messages come back (basic.return, always BEFORE the ack) instead of vanishing.
 */
export function createPublisher({ rabbit, logger = console, confirmTimeoutMs = 5_000 }) {
  let channel = null;
  let drained = null;            // pending 'drain' wait when the socket buffer is full
  let returned = new Set();

  function waitForDrain(ch) {
    drained = new Promise((resolve) => {
      const done = () => { ch.off('drain', done); ch.off('close', done); drained = null; resolve(); };
      ch.on('drain', done);
      ch.on('close', done);      // never wait forever on a dead channel
    });
  }

  rabbit.onConnected(async (conn) => {
    const ch = await conn.createConfirmChannel();
    ch.on('error', (err) => logger.error({ err: err.message }, 'publisher channel error'));
    ch.on('close', () => { if (channel === ch) channel = null; });
    returned = trackReturns(ch);
    channel = ch;
  });

  return {
    /**
     * @param {{ exchange: string, routingKey: string, envelope: object, headers?: object }} message
     */
    async publish({ exchange, routingKey, envelope, headers = {} }) {
      if (drained) await drained;                   // backpressure from the previous publish
      const ch = channel;
      if (!ch) throw new BrokerUnavailableError(); // the outbox keeps the message; retry later (Part 17)

      const messageId = messageIdOf(envelope);
      const options = {
        persistent: true,                       // deliveryMode 2: survive broker restart
        mandatory: true,
        contentType: 'application/json',
        messageId,
        type: messageTypeOf(envelope),
        correlationId: envelope.correlationId,
        timestamp: Math.floor(Date.now() / 1000),
        appId: rabbit.name,
        headers,
      };

      const writable = await publishConfirmed(ch, returned, {
        exchange, routingKey, content: Buffer.from(JSON.stringify(envelope)), options, timeoutMs: confirmTimeoutMs,
      });
      // false = amqplib's write buffer is full: the NEXT publish waits for 'drain'
      if (!writable && !drained) waitForDrain(ch);
    },
  };
}
