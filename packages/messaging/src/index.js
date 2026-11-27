// @shopflow/messaging — the messaging shared kernel (Part 2.10): envelope shape, not business payloads.
export {
  createEvent, createCommand, isEvent, messageIdOf, messageTypeOf,
  validateEnvelope, assertValidEnvelope, toOutboxMessage,
} from './envelope.js';
export { createPgInbox, PROCESSED_MESSAGES_DDL, purgeProcessedMessages } from './pg-inbox.js';
export * from './rabbitmq/index.js';
export * from './kafka/index.js';
export {
  createOutboxPublisher, createBrokerTransports, isPermanentPublishError,
  outboxBacklog, purgePublishedOutbox, requeueParkedOutbox, OUTBOX_PUBLISHER_DDL,
} from './outbox/publisher.js';
export { createOutboxRunners } from './outbox/runners.js';
export { createPgOutbox } from './outbox/pg-outbox.js';
