import { createErrorHandler } from '@shopflow/service-kit';
import { DomainError } from '../../../domain/errors.js';
import { ApplicationError } from '../../../application/errors.js';
import { UpstreamError } from '@shopflow/resilience';
import { DatabaseDeadlineError } from '@shopflow/postgres';

/** order-service error codes → HTTP status. Everything else lives in @shopflow/service-kit. */
const STATUS_BY_CODE = {
  NOT_FOUND: 404,
  INVALID_CURSOR: 400,
  IDEMPOTENCY_KEY_REUSED: 409,
  INVALID_STATE_TRANSITION: 409,
  UNKNOWN_PRODUCT: 422,
  PRICE_CHANGED: 422,
  EXPECTED_TOTAL_REQUIRED: 422,   // Part 35.6 flag checkout.require-expected-total
  UPSTREAM_TIMEOUT: 503,
  UPSTREAM_UNAVAILABLE: 503,
  UPSTREAM_ERROR: 503,
  CIRCUIT_OPEN: 503,
  BULKHEAD_FULL: 503,
  DEADLINE_EXCEEDED: 504,                   // Part 25.6: the caller had no time left
};

export const errorHandler = () =>
  createErrorHandler({ knownErrors: [DomainError, ApplicationError, UpstreamError, DatabaseDeadlineError], statusByCode: STATUS_BY_CODE });
