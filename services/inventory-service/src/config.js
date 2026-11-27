import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('inventory-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().positive().default(3004),
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(3104),
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  // Part 27.2: DATABASE_URL points to PgBouncer (API processes). Workers and migrations need a direct URL.
  DATABASE_BEHIND_POOLER: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  JWT_ISSUER: z.string().min(1),
  JWT_AUDIENCE: z.string().min(1),
  JWKS_URL: z.string().url(),
  // Only the worker needs RabbitMQ; the API process starts without it.
  RABBITMQ_URL: z.string().regex(/^amqps?:\/\//, 'must start with amqp:// or amqps://').optional(),
  // Worker only: Kafka for the outbox publisher and the catalog consumer (Part 17)
  KAFKA_BROKERS: z.string().min(1).transform((s) => s.split(',').map((b) => b.trim())).optional(),
  // Part 34: Amazon MSK's TLS listener (9094). Lab/compose: off. A CA file only for a private CA (lab).
  KAFKA_TLS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  KAFKA_TLS_CA_FILE: z.string().optional(),
  // Outbox publisher (Part 17): worker only
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(5_000).default(200),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  RABBITMQ_PREFETCH: z.coerce.number().int().min(1).max(500).default(10),
  // Inbox rows must outlive every possible duplicate: retry budget (≈13 min) + DLQ replay SLA (7 days).
  INBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  // Part 26.5: time-based jobs run only while this process's clock agrees with the database's
  MAX_CLOCK_SKEW_MS: z.coerce.number().int().min(10).default(1_000),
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
