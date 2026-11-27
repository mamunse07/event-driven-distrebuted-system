import pino from 'pino';
import { currentTraceIds } from '@shopflow/observability';

/**
 * Structured JSON logger. One line = one JSON object, shipped to Loki (Part 29.2).
 * trace_id / span_id are added to every line written while a span is active.
 * Secrets and PII are redacted at the source — never rely on "we just won't log it".
 */
export function createLogger({ service, level, environment, destination }) {
  return pino({
    level,
    base: { service, env: environment },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    // Part 29.2: every line written inside a traced request/message carries trace_id and span_id
    mixin: currentTraceIds,
    redact: {
      // Part 24.9: tokens and secrets too — one and two levels deep (pino paths are explicit)
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        '*.paymentToken', '*.*.paymentToken',
        '*.password', '*.*.password',
        '*.shippingAddress', '*.*.shippingAddress',
        '*.accessToken', '*.refreshToken', '*.access_token', '*.clientSecret', '*.client_secret',
        '*.*.accessToken', '*.*.refreshToken',
        'authorization', 'password', 'refreshToken', 'accessToken',
      ],
      censor: '[REDACTED]',
    },
  }, destination);                                   // destination: tests capture the output (Part 24.9)
}
