import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('auth-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().positive().default(3001),            // Part 5: JWKS_URL=http://localhost:3001/...
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(3101),
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  // Part 27.2: DATABASE_URL points to PgBouncer (API processes). Workers and migrations need a direct URL.
  DATABASE_BEHIND_POOLER: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

  JWT_ISSUER: z.string().min(1),
  JWT_AUDIENCE: z.string().min(1),
  ACCESS_TOKEN_TTL_S: z.coerce.number().int().min(60).max(3_600).default(15 * 60),
  REFRESH_TOKEN_TTL_S: z.coerce.number().int().min(3_600).default(14 * 86_400),
  REFRESH_FAMILY_TTL_S: z.coerce.number().int().min(3_600).default(60 * 86_400),
  SERVICE_TOKEN_TTL_S: z.coerce.number().int().min(60).max(3_600).default(5 * 60),

  // 32 bytes, base64. Encrypts private signing keys at rest (Part 23.2). From a secret store in production (Part 24).
  AUTH_KEY_ENCRYPTION_KEY: z.string().transform((s) => Buffer.from(s, 'base64'))
    .refine((b) => b.length === 32, 'must be 32 bytes, base64-encoded'),
  KEY_PUBLISH_BEFORE_USE_MS: z.coerce.number().int().min(0).default(15 * 60_000),
  KEY_RETIRE_AFTER_MS: z.coerce.number().int().min(0).default(30 * 60_000),
  VERIFIER_JWKS_CACHE_MS: z.coerce.number().int().min(0).default(10 * 60_000),   // what gateway + services use (Part 22)

  // Login brute-force limits (security control → the noeviction Redis, ADR-006 decision 6)
  RATE_LIMIT_REDIS_URL: z.string().startsWith('redis').optional(),
  LOGIN_ATTEMPTS_PER_EMAIL: z.coerce.number().int().min(1).default(10),
  LOGIN_ATTEMPTS_PER_IP: z.coerce.number().int().min(1).default(100),
  LOGIN_WINDOW_MS: z.coerce.number().int().min(1_000).default(15 * 60_000),
  AUTH_INSTANCES: z.coerce.number().int().min(1).default(2),

  // Password hashing (Part 24.6, ADR-020): argon2id for new hashes; scrypt hashes from Part 23 still
  // verify and are upgraded at the next login. Tests lower the cost; production keeps the defaults.
  PASSWORD_HASH: z.enum(['argon2id', 'scrypt']).default('argon2id'),
  ARGON2_MEMORY_KIB: z.coerce.number().int().min(8_192).default(19_456),
  ARGON2_TIME: z.coerce.number().int().min(1).default(2),
  SCRYPT_N: z.coerce.number().int().min(1_024).default(2 ** 15),
  SCRYPT_P: z.coerce.number().int().min(1).default(3),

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
