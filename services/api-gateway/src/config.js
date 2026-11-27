import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const url = z.string().url();
const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('api-gateway'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().positive().default(8080),

  // Upstreams (Part 4 API catalog). user-service is not built yet.
  AUTH_SERVICE_URL: url,                                              // Part 23
  PRODUCT_SERVICE_URL: url,
  SEARCH_SERVICE_URL: url,
  ORDER_SERVICE_URL: url,
  INVENTORY_SERVICE_URL: url,
  PAYMENT_SERVICE_URL: url,

  JWT_ISSUER: z.string().min(1),
  JWT_AUDIENCE: z.string().min(1),
  JWKS_URL: url,

  // Part 22.3 — a SEPARATE Redis with maxmemory-policy noeviction (ADR-006 decision 6). Optional:
  // without it every instance limits locally.
  RATE_LIMIT_REDIS_URL: z.string().startsWith('redis').optional(),
  RATE_LIMIT_ANONYMOUS_PER_MIN: z.coerce.number().int().min(1).default(120),
  RATE_LIMIT_USER_PER_MIN: z.coerce.number().int().min(1).default(600),
  GATEWAY_INSTANCES: z.coerce.number().int().min(1).default(3),       // for the local fallback share

  CORS_ORIGINS: z.string().default('')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),        // the load balancer in front of us
  MAX_BODY_BYTES: z.coerce.number().int().min(1_024).default(256 * 1_024),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).default(5_000),  // Part 4.7: gateway 5 s …
  CHECKOUT_TIMEOUT_MS: z.coerce.number().int().min(100).default(2_000),  // … checkout 2 s
  // Part 25.3: requests in flight per upstream; above the 200 pooled sockets up to 56 wait, the rest 503
  UPSTREAM_MAX_IN_FLIGHT: z.coerce.number().int().min(1).default(256),

  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(5_000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(25_000),
});

export function loadConfig(env = process.env) {
  const result = ConfigSchema.safeParse(withFileSecrets(env)); // Part 31.5: NAME_FILE → NAME
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  return Object.freeze(result.data);
}
