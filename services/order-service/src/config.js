import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('order-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().positive().default(3000),
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(3100),
  DATABASE_URL: z.string().url(),
  // Part 35.6: feature flags from a mounted ConfigMap (JSON); unset = every flag answers its code default
  FEATURE_FLAGS_FILE: z.string().optional(),
  // Part 36.6: which cursor format list endpoints ISSUE. Every Part 36 pod READS both. `legacy` (default in the
  // Part 36 release) keeps old pods — during the rollout, and after a rollback — able to continue a listing;
  // switch to `v1` (query-bound) once no pod older than Part 36 can run again. A config change, not a release.
  CURSOR_FORMAT: z.enum(['legacy', 'v1']).default('legacy'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  // Part 27.2: DATABASE_URL points to PgBouncer (API processes). Workers and migrations need a direct URL.
  DATABASE_BEHIND_POOLER: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Part 21: per-customer checkout limit (card-testing protection). Without REDIS_URL: no limit.
  REDIS_URL: z.string().startsWith('redis').optional(),
  CHECKOUT_RATE_LIMIT: z.coerce.number().int().min(1).default(10),
  CHECKOUT_RATE_WINDOW_MS: z.coerce.number().int().min(1_000).default(10 * 60_000),
  PRODUCT_SERVICE_URL: z.string().url(),
  // Part 23.5: service identity for calls to product-service (client credentials at auth-service)
  AUTH_TOKEN_URL: z.string().url().optional(),
  SERVICE_CLIENT_ID: z.string().default('order-service'),
  SERVICE_CLIENT_SECRET: z.string().min(16).optional(),
  // product-service call budget (Part 7): per attempt, whole call incl. retries, attempts, bulkhead
  PRODUCT_SERVICE_TIMEOUT_MS: z.coerce.number().int().min(50).max(5_000).default(300),
  PRODUCT_SERVICE_DEADLINE_MS: z.coerce.number().int().min(50).max(10_000).default(700),
  PRODUCT_SERVICE_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(2),
  PRODUCT_SERVICE_MAX_CONCURRENT: z.coerce.number().int().min(1).max(200).default(20),
  PRODUCT_SERVICE_MAX_QUEUE: z.coerce.number().int().min(0).max(1_000).default(40),
  // Part 25.6: retries may add at most this share of extra load to product-service (retry budget)
  PRODUCT_SERVICE_RETRY_BUDGET_RATIO: z.coerce.number().min(0).max(1).default(0.1),
  // Part 25.7: circuit-breaker statistics window (Part 7 used opossum's 10 s; the chaos lab showed it reacts too slowly)
  PRODUCT_SERVICE_BREAKER_WINDOW_MS: z.coerce.number().int().min(1_000).max(60_000).default(3_000),
  // Part 25.3 load shedding: Little's law — ~200 checkouts/s per pod × ~300 ms ≈ 60 in flight
  MAX_IN_FLIGHT: z.coerce.number().int().min(1).default(64),
  MAX_EVENT_LOOP_DELAY_MS: z.coerce.number().int().min(10).default(250),
  // Part 25.6 deadlines: budget when no x-timeout-ms header came, and the cap on what a caller may ask
  REQUEST_DEFAULT_TIMEOUT_MS: z.coerce.number().int().min(100).default(5_000),
  REQUEST_MAX_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  // Worker only (Part 16): the saga's reply consumer. The API process does not need Kafka.
  KAFKA_BROKERS: z.string().min(1).transform((s) => s.split(',').map((b) => b.trim())).optional(),
  // Part 34: Amazon MSK's TLS listener (9094). Lab/compose: off. A CA file only for a private CA (lab).
  KAFKA_TLS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  KAFKA_TLS_CA_FILE: z.string().optional(),
  KAFKA_CONCURRENCY: z.coerce.number().int().min(1).max(12).default(3),
  RABBITMQ_URL: z.string().regex(/^amqps?:\/\//, 'must start with amqp:// or amqps://').optional(),
  // Outbox publisher (Part 17): worker only
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(5_000).default(200),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  SAGA_TIMEOUT_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  JWT_ISSUER: z.string().min(1),
  JWT_AUDIENCE: z.string().min(1),
  JWKS_URL: z.string().url(),
  // Part 28.3: at-rest encryption of the PSP token in checkout_sagas (32 bytes, base64). Required outside
  // NODE_ENV=test (there: a random key per process). The API and the worker must have the same key.
  PAYMENT_TOKEN_KEY: z.string().transform((s) => Buffer.from(s, 'base64'))
    .refine((b) => b.length === 32, 'must be 32 bytes, base64-encoded').optional(),
  // expand-and-contract phase of payment_token (Part 28.3): 0.28 = dual, 0.29 = encrypted
  PAYMENT_TOKEN_STORAGE: z.enum(['dual', 'encrypted']).default('dual'),
  // In Kubernetes: a few seconds so the Service endpoints drop the pod before we stop accepting
  // Part 26.5: time-based jobs run only while this process's clock agrees with the database's
  MAX_CLOCK_SKEW_MS: z.coerce.number().int().min(10).default(1_000),
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(5_000),
  // Must be LOWER than Kubernetes terminationGracePeriodSeconds (default 30s)
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(25_000),
});

/**
 * Fail fast: an invalid configuration must stop the process at startup,
 * not surface as a strange error at 3 a.m.
 */
export function loadConfig(env = process.env) {
  const result = ConfigSchema.safeParse(withFileSecrets(env)); // Part 31.5: NAME_FILE → NAME
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  return Object.freeze(result.data);
}
