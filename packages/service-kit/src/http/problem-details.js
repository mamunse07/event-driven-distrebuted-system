import { HttpError } from './http-error.js';

// Part 32 fix (found by the Kubernetes lab): PostgreSQL unreachable is a dependency outage — 503 + Retry-After,
// the same rule Part 25.4 applied to MongoDB in product-service. Until Part 32 the Postgres services answered 500.
const PG_UNAVAILABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  '57P01', '57P02', '57P03', '08000', '08001', '08003', '08006']);   // admin shutdown, cannot connect now, connection failures
export function isDatabaseUnavailable(err) {
  if (PG_UNAVAILABLE_CODES.has(err?.code)) return true;
  return /Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error/.test(err?.message ?? '');
}

const typeUri = (code) => `https://shopflow.example/problems/${code.toLowerCase().replaceAll('_', '-')}`;

/**
 * RFC 9457 error middleware shared by all services.
 * The ONLY service-specific inputs: which error classes are "known" (domain/application errors
 * carrying a `code`) and how codes map to HTTP status. Unknown codes of known errors → 422.
 *
 * @param {{ knownErrors: Function[], statusByCode?: Record<string, number> }} options
 */
export function createErrorHandler({ knownErrors, statusByCode = {} }) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    let status;
    let code;
    let detail;
    let extra = {};

    if (err instanceof HttpError) {
      ({ status, code } = err);
      detail = err.message;
      extra = err.details;
    } else if (knownErrors.some((E) => err instanceof E)) {
      code = err.code;
      status = statusByCode[code] ?? 422;
      detail = err.message;
      extra = err.details;
    } else if (err?.type === 'entity.parse.failed') {
      status = 400; code = 'MALFORMED_JSON'; detail = 'request body is not valid JSON';
    } else if (err?.type === 'entity.too.large') {
      status = 413; code = 'PAYLOAD_TOO_LARGE'; detail = 'request body is too large';
    } else if (isDatabaseUnavailable(err)) {
      status = 503; code = 'DATABASE_UNAVAILABLE'; detail = 'a database is temporarily unavailable, retry';
    } else {
      status = 500; code = 'INTERNAL_ERROR'; detail = 'an unexpected error occurred';
      (req.log ?? console).error({ err }, 'unhandled error');
    }

    if (status === 503) {
      res.set('retry-after', '2');
      req.log?.warn({ code, detail }, 'upstream failure');
    }

    res.status(status).type('application/problem+json').json({
      type: typeUri(code), title: code, status, detail,
      instance: req.originalUrl, requestId: req.context?.requestId, ...extra,
    });
  };
}
