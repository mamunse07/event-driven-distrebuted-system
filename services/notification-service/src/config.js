import { z } from 'zod';
import { withFileSecrets } from '@shopflow/service-kit';

const ConfigSchema = z.object({
  SERVICE_NAME: z.string().default('notification-service'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(3108),
  RABBITMQ_URL: z.string().regex(/^amqps?:\/\//, 'must start with amqp:// or amqps://'),
  RABBITMQ_PREFETCH: z.coerce.number().int().min(1).max(500).default(20),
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
