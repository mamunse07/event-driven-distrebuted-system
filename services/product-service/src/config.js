import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('product-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().positive().default(3002),
  MONGO_URL: z.string().startsWith('mongodb'),
  MONGO_DB_NAME: z.string().default('product_db'),
  // Part 36.6: which cursor format list endpoints ISSUE. Every Part 36 pod READS both. `legacy` (default in the
  // Part 36 release) keeps old pods — during the rollout, and after a rollback — able to continue a listing;
  // switch to `v1` (query-bound) once no pod older than Part 36 can run again. A config change, not a release.
  CURSOR_FORMAT: z.enum(['legacy', 'v1']).default('legacy'),
  JWT_ISSUER: z.string().min(1),
  JWT_AUDIENCE: z.string().min(1),
  JWKS_URL: z.string().url(),
  // Part 21: optional. Without it the service reads MongoDB directly — the cache is an optimisation.
  REDIS_URL: z.string().startsWith('redis').optional(),
  CACHE_TTL_MS: z.coerce.number().int().min(1_000).default(5 * 60_000),
  // Part 25.4: how long a cached product page may stand in for an unavailable MongoDB (0 = off)
  CACHE_STALE_IF_ERROR_MS: z.coerce.number().int().min(0).default(24 * 60 * 60_000),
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
