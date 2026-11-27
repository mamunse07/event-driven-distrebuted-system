export class UnroutableMessageError extends Error {
  constructor(exchange, routingKey) {
    super(`no queue is bound for ${exchange} / ${routingKey}`);
    this.name = 'UnroutableMessageError';
  }
}

/**
 * Track basic.return on a confirm channel. RabbitMQ sends the return BEFORE the ack,
 * so by the time the confirm callback runs the id is already in the set.
 */
export function trackReturns(channel) {
  const returned = new Set();
  channel.on('return', (msg) => returned.add(msg.properties.messageId));
  return returned;
}

/**
 * Publish on a CONFIRM channel and resolve only when the broker has taken responsibility.
 * Rejects with UnroutableMessageError (mandatory + no binding), the broker's nack,
 * or a timeout (outcome UNKNOWN — the caller must be able to resend with the same messageId).
 * @returns {Promise<boolean>} amqplib's write-buffer flag: false = wait for 'drain' before the next publish
 */
export function publishConfirmed(channel, returned, { exchange, routingKey, content, options, timeoutMs = 5_000 }) {
  const messageId = options.messageId;
  let writable = true;
  const confirmed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`publisher confirm timeout for ${messageId}`)), timeoutMs);
    writable = channel.publish(exchange, routingKey, content, { mandatory: true, ...options }, (err) => {
      clearTimeout(timer);
      // setImmediate tolerates clients/emulators that report return and ack the other way round.
      setImmediate(() => {
        if (returned.delete(messageId)) return reject(new UnroutableMessageError(exchange, routingKey));
        if (err) return reject(err);
        return resolve();
      });
    });
  });
  return confirmed.then(() => writable);
}
