import { z } from 'zod';

/**
 * HTTP-layer validation: SHAPE and TYPES only.
 * Business rules (max quantity, postal code formats, duplicate SKUs) live in the domain,
 * so they hold no matter which adapter calls the use case.
 */
export const PlaceOrderBody = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  items: z.array(z.object({
    sku: z.string().min(1).max(64),
    quantity: z.number().int(),
  }).strict()).min(1).max(50),
  expectedTotalAmount: z.number().int().nonnegative().optional(),
  shippingAddress: z.object({
    recipientName: z.string(),
    line1: z.string(),
    line2: z.string().nullish(),
    postalCode: z.string(),
    city: z.string(),
    countryCode: z.string(),
  }).strict(),
  paymentToken: z.string().min(1).max(200),
}).strict();

// Part 36.3: filters and sorts are an ALLOW-LIST, each backed by an index (orders_customer_created_idx;
// status: orders_customer_status_created_idx, migration 008 — the pagination lab showed why).
// Unknown query parameters stay ignored, as since Part 5 — making them an error now would break clients.
export const ListOrdersQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(500).optional(),
  status: z.enum(['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED', 'CANCELLING', 'CANCELLED']).optional(),
  sort: z.enum(['-createdAt', 'createdAt']).default('-createdAt'),
});

// Part 36.4: the IETF draft (draft-ietf-httpapi-idempotency-key-header) writes the key as a structured-field
// STRING, i.e. quoted: Idempotency-Key: "8e03978e-…". ShopFlow has accepted the bare UUID since Part 18 and
// keeps doing so; the quoted form is accepted too (a request-side widening: non-breaking).
export const IdempotencyKeyHeader = z.string()
  .transform((v) => (v.length > 1 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v))
  .pipe(z.string().uuid());
