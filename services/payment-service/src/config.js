import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('payment-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().positive().default(3006),           // API: PayFast webhooks (Part 18)
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(3106),
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  // Part 27.2: DATABASE_URL points to PgBouncer (API processes). Workers and migrations need a direct URL.
  DATABASE_BEHIND_POOLER: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  RABBITMQ_URL: z.string().regex(/^amqps?:\/\//, 'must start with amqp:// or amqps://').optional(),
  // Worker only: Kafka for the outbox publisher (Part 17)
  KAFKA_BROKERS: z.string().min(1).transform((s) => s.split(',').map((b) => b.trim())).optional(),
  // Part 34: Amazon MSK's TLS listener (9094). Lab/compose: off. A CA file only for a private CA (lab).
  KAFKA_TLS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  KAFKA_TLS_CA_FILE: z.string().optional(),
  // Outbox publisher (Part 17): worker only
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(5_000).default(200),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  RABBITMQ_PREFETCH: z.coerce.number().int().min(1).max(500).default(10),
  // Part 18.3: webhook HMAC secret (API only; from the secret manager, never in git) and replay window
  PAYFAST_WEBHOOK_SECRET: z.string().min(16).optional(),
  WEBHOOK_TOLERANCE_S: z.coerce.number().int().min(30).max(3_600).default(300),
  // Reconciliation: INITIATED payments older than this are settled with PayFast (worker, every minute)
  RECONCILE_AFTER_MS: z.coerce.number().int().min(60_000).default(10 * 60_000),
  PSP_ADAPTER: z.enum(['fake']).default('fake'),   // 'payfast' arrives with the real adapter (Part 18/24)
  // Part 38.5 drills, FAKE adapter only: PayFast answers this much later, inside the window "startEpochMs-endEpochMs"
  // (no window = always). The charge happens at the END of the delay — a caller that gave up may still have paid.
  PSP_FAKE_LATENCY_MS: z.coerce.number().int().min(0).max(120_000).default(0),
  PSP_FAKE_LATENCY_WINDOW: z.string().regex(/^\d+-\d+$/).optional(),
  // Part 26.5: time-based jobs run only while this process's clock agrees with the database's
  MAX_CLOCK_SKEW_MS: z.coerce.number().int().min(10).default(1_000),
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(0),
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
