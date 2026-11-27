import { createRequire } from 'node:module';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const require = createRequire(import.meta.url);
const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validateEvent = ajv.compile(require('./schemas/event-envelope.v1.json'));
const validateCommand = ajv.compile(require('./schemas/command-envelope.v1.json'));

const drop = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

/** A fact that happened. Named in the past tense; owned by the producer (Part 8.7). */
export function createEvent({
  id, type, version = 1, occurredAt, producer, aggregateType, aggregateId,
  correlationId, causationId, traceparent, payload,
}) {
  return drop({
    eventId: id,
    eventType: type,
    eventVersion: version,
    occurredAt,
    producer,
    aggregateType,
    aggregateId,
    correlationId,
    causationId,
    traceparent,
    payload,
  });
}

/** A request to do something. Named imperatively; the contract is owned by the RECEIVER. */
export function createCommand({
  id, type, version = 1, sentAt, sender, replyTo, correlationId, causationId, traceparent, payload,
}) {
  return drop({
    messageId: id,
    messageType: type,
    messageVersion: version,
    sentAt,
    sender,
    replyTo,
    correlationId,
    causationId,
    traceparent,
    payload,
  });
}

export const isEvent = (envelope) => typeof envelope?.eventId === 'string';
export const messageIdOf = (envelope) => envelope.eventId ?? envelope.messageId;
export const messageTypeOf = (envelope) => envelope.eventType ?? envelope.messageType;

export function validateEnvelope(envelope) {
  const validate = isEvent(envelope) ? validateEvent : validateCommand;
  const valid = validate(envelope);
  return {
    valid,
    errors: valid ? [] : validate.errors.map((e) => `${e.instancePath || '(root)'} ${e.message}`),
  };
}

export function assertValidEnvelope(envelope) {
  const { valid, errors } = validateEnvelope(envelope);
  if (!valid) throw new Error(`invalid ${messageTypeOf(envelope) ?? 'message'} envelope: ${errors.join('; ')}`);
  return envelope;
}

/**
 * Outbox row shape shared by every producer (PostgreSQL and MongoDB outboxes).
 * destination: Kafka topic (events) or RabbitMQ exchange (commands).
 * routingKey:  Kafka partition key (events) or RabbitMQ routing key (commands).
 */
export function toOutboxMessage(envelope, { destination, routingKey }) {
  return {
    id: messageIdOf(envelope),
    kind: isEvent(envelope) ? 'event' : 'command',
    destination,
    routingKey,
    messageType: messageTypeOf(envelope),
    envelope,
  };
}
