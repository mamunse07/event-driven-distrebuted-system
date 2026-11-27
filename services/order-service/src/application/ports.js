/**
 * Ports: what the application layer NEEDS from the outside world.
 * Adapters (src/adapters/*) implement them. The application never imports an adapter.
 * (JSDoc only — JavaScript has no interfaces; tests use in-memory fakes.)
 *
 * @typedef {object} RequestContext
 * @property {string} correlationId
 * @property {string} requestId
 *
 * @typedef {object} CatalogPort
 * @property {(skus: string[], ctx: RequestContext) => Promise<Map<string, {name: string, priceMinor: number, currency: string}>>} getPricesForSkus
 *
 * @typedef {(work: (tx: unknown) => Promise<any>) => Promise<any>} UnitOfWork
 *   Runs work inside ONE database transaction; commits or rolls back.
 *
 * @typedef {object} OrderRepository
 * @property {(tx: unknown, order: import('../domain/order.js').Order) => Promise<void>} insert
 * @property {(id: string) => Promise<import('../domain/order.js').Order | null>} findById
 * @property {(customerId: string, page: {limit: number, after?: {createdAt: string, id: string}}) => Promise<import('../domain/order.js').Order[]>} listByCustomer
 *
 * @typedef {object} IdempotencyStore
 * @property {(customerId: string, key: string) => Promise<{requestHash: string, orderId: string} | null>} find
 * @property {(tx: unknown, record: {customerId: string, key: string, requestHash: string, orderId: string}) => Promise<boolean>} claim
 *   Returns false if the key already exists (waits for a concurrent transaction holding it).
 *
 * @typedef {object} Outbox
 * @property {(tx: unknown, messages: OutboxMessage[]) => Promise<void>} add
 *
 * @typedef {object} OutboxMessage
 * @property {string} id
 * @property {'event'|'command'} kind
 * @property {string} destination   Kafka topic or RabbitMQ exchange
 * @property {string} routingKey    Kafka partition key or RabbitMQ routing key
 * @property {string} messageType
 * @property {object} envelope
 *
 * @typedef {object} Clock
 * @property {() => Date} now
 *
 * @typedef {object} IdGenerator
 * @property {() => string} orderId
 * @property {() => string} messageId
 */
export {};
