import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('search-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(3109),
  MONGO_URL: z.string().startsWith('mongodb'),
  // Part 36.6: which cursor format list endpoints ISSUE. Every Part 36 pod READS both. `legacy` (default in the
  // Part 36 release) keeps old pods — during the rollout, and after a rollback — able to continue a listing;
  // switch to `v1` (query-bound) once no pod older than Part 36 can run again. A config change, not a release.
  CURSOR_FORMAT: z.enum(['legacy', 'v1']).default('legacy'),
  KAFKA_BROKERS: z.string().min(1).transform((s) => s.split(',').map((b) => b.trim())),
  // Part 34: Amazon MSK's TLS listener (9094). Lab/compose: off. A CA file only for a private CA (lab).
  KAFKA_TLS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  KAFKA_TLS_CA_FILE: z.string().optional(),
  PROJECTION_VERSION: z.coerce.number().int().min(1).default(1),
  KAFKA_RETRY_TOPIC_REPLICATION: z.coerce.number().int().min(1).max(5).default(3), // dev single broker: 1
  KAFKA_CONCURRENCY: z.coerce.number().int().min(1).max(18).default(4),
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

/** The API process needs no Kafka (Part 19): it only reads the read model. */
const ApiConfigSchema = ConfigSchema.omit({ KAFKA_BROKERS: true, KAFKA_TLS: true, KAFKA_TLS_CA_FILE: true, KAFKA_RETRY_TOPIC_REPLICATION: true, KAFKA_CONCURRENCY: true })
  .extend({ PORT: z.coerce.number().int().positive().default(3009) });
export function loadApiConfig(env = process.env) {
  const result = ApiConfigSchema.safeParse(withFileSecrets(env)); // Part 31.5: NAME_FILE → NAME
  if (!result.success) throw new Error(`Invalid configuration:\n${result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  return Object.freeze(result.data);
}

export const SEARCH_TOPICS = ['catalog.product-events.v1', 'inventory.stock-events.v1'];
export const indexerGroupId = (config) => `${config.SERVICE_NAME}.indexer.v${config.PROJECTION_VERSION}`;
