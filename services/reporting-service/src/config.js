import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('reporting-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(3110),
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  KAFKA_BROKERS: z.string().min(1).transform((s) => s.split(',').map((b) => b.trim())),
  // Part 34: Amazon MSK's TLS listener (9094). Lab/compose: off. A CA file only for a private CA (lab).
  KAFKA_TLS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  KAFKA_TLS_CA_FILE: z.string().optional(),
  PROJECTION_VERSION: z.coerce.number().int().min(1).default(1),
  KAFKA_RETRY_TOPIC_REPLICATION: z.coerce.number().int().min(1).max(5).default(3), // dev single broker: 1
  KAFKA_CONCURRENCY: z.coerce.number().int().min(1).max(12).default(3),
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

/** The group id carries the projection version: a new version = a new group = read from the start. */
export const orderFactsGroupId = (config) => `${config.SERVICE_NAME}.order-facts.v${config.PROJECTION_VERSION}`;
