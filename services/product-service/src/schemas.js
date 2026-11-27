import { z } from 'zod';

const Sku = z.string().regex(/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/).max(64);

const Variant = z.object({
  sku: Sku,
  label: z.string().max(100).optional(),
  attributes: z.record(z.string(), z.string()).default({}),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
}).strict();

export const CreateProductBody = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(5_000).optional(),
  categoryPath: z.array(z.string().min(1).max(50)).min(1).max(5),
  variants: z.array(Variant).min(1),
}).strict();

export const UpdateProductBody = CreateProductBody.partial().strict();

export const ListQuery = z.object({
  category: z.string().max(50).optional(),
  cursor: z.string().max(200).optional(),          // Part 36.3: 100 → 200 (the bound cursor is longer; widening a request limit is non-breaking)
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();   // Part 23: the old `skus` price-lookup mode moved to GET /internal/prices (service token)

export const PricesQuery = z.object({
  skus: z.string().min(1).max(5_000),
}).strict();
