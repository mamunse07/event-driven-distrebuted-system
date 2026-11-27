import { createLogger, createLifecycle } from '@shopflow/service-kit';
import { createRedis, createRateLimiter } from '@shopflow/cache';
import { createPool, makeUnitOfWork, ping } from './adapters/persistence/db.js';
import { createUserRepository } from './adapters/persistence/users.repository.js';
import { createRefreshTokenRepository } from './adapters/persistence/refresh-tokens.repository.js';
import { createKeyRepository } from './adapters/persistence/keys.repository.js';
import { createClientRepository } from './adapters/persistence/clients.repository.js';
import { createKeyManager, assertTimingRules } from './application/key-manager.js';
import { createPasswordHasher } from './application/passwords.js';
import { makeAuth } from './application/auth.js';

export function buildContainer(config, overrides = {}) {
  const logger = overrides.logger ?? createLogger({ service: config.SERVICE_NAME, level: config.LOG_LEVEL, environment: config.NODE_ENV });
  const lifecycle = createLifecycle({ logger, drainMs: config.SHUTDOWN_DRAIN_MS, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
  const pool = overrides.pool ?? createPool({ connectionString: config.DATABASE_URL, max: config.DATABASE_POOL_MAX, applicationName: config.SERVICE_NAME, behindPooler: config.DATABASE_BEHIND_POOLER });
  pool.on('error', (err) => logger.error({ err }, 'idle PostgreSQL client error'));
  const clock = overrides.clock ?? { now: () => new Date() };

  assertTimingRules({
    publishBeforeUseMs: config.KEY_PUBLISH_BEFORE_USE_MS, retireAfterMs: config.KEY_RETIRE_AFTER_MS,
    verifierJwksCacheMs: config.VERIFIER_JWKS_CACHE_MS, accessTokenTtlS: config.ACCESS_TOKEN_TTL_S,
  });
  const keyManager = createKeyManager({
    keys: createKeyRepository(pool), kek: config.AUTH_KEY_ENCRYPTION_KEY, now: clock.now,
    publishBeforeUseMs: config.KEY_PUBLISH_BEFORE_USE_MS, retireAfterMs: config.KEY_RETIRE_AFTER_MS, logger,
  });

  // Brute-force limits: Redis down → each instance enforces its share locally (never fully open).
  const unreachable = { client: { eval: async () => { throw new Error('no RATE_LIMIT_REDIS_URL'); } } };
  const redis = overrides.redis ?? (config.RATE_LIMIT_REDIS_URL ? createRedis({ url: config.RATE_LIMIT_REDIS_URL, logger, name: 'auth-ratelimit' }) : null);
  const limiter = (name, limit) => createRateLimiter({
    redis: redis ?? unreachable, name, limit, windowMs: config.LOGIN_WINDOW_MS,
    localLimit: Math.ceil(limit / config.AUTH_INSTANCES), logger,
  });
  const loginLimiters = overrides.loginLimiters ?? {
    byEmail: limiter('auth:login:email', config.LOGIN_ATTEMPTS_PER_EMAIL),
    byIp: limiter('auth:login:ip', config.LOGIN_ATTEMPTS_PER_IP),
  };

  const users = createUserRepository(pool);
  const auth = makeAuth({
    pool, unitOfWork: makeUnitOfWork(pool), users, refreshTokens: createRefreshTokenRepository(), clients: createClientRepository(pool),
    keyManager, passwords: createPasswordHasher({
      algorithm: config.PASSWORD_HASH,
      argon2: { memoryCost: config.ARGON2_MEMORY_KIB, timeCost: config.ARGON2_TIME, parallelism: 1 },
      scrypt: { N: config.SCRYPT_N, r: 8, p: config.SCRYPT_P },
    }), loginLimiters, clock, config, logger,
  });

  async function readiness() {
    if (lifecycle.isShuttingDown) return { ready: false, checks: { shutdown: 'in_progress' } };
    try { await ping(pool); return { ready: true, checks: { database: 'ok' } }; } catch { return { ready: false, checks: { database: 'unreachable' } }; }
  }
  return { config, logger, lifecycle, pool, redis, keyManager, auth, users, readiness };
}
