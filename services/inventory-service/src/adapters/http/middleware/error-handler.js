import { createErrorHandler } from '@shopflow/service-kit';
import { InventoryDomainError } from '../../../domain/errors.js';
import { ApplicationError } from '../../../application/errors.js';

/** inventory-service error codes → HTTP status. */
const STATUS_BY_CODE = {
  NOT_FOUND: 404,
  ADJUSTMENT_BELOW_RESERVED: 409,
  RESERVATION_CONFLICT: 409,
  INVALID_ADJUSTMENT: 422,
};

export const errorHandler = () =>
  createErrorHandler({ knownErrors: [InventoryDomainError, ApplicationError], statusByCode: STATUS_BY_CODE });
