// Outbox port — PostgreSQL adapter. Shared since Part 17 (@shopflow/messaging createPgOutbox);
// the worker's createOutboxRunners publishes what is written here.
export { createPgOutbox as createOutboxRepository } from '@shopflow/messaging';
