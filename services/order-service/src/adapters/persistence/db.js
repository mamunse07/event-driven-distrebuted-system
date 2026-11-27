// Moved to @shopflow/postgres in Part 10 (rule of three). Kept as the service's import point.
export { createPool, makeUnitOfWork, ping, DatabaseDeadlineError, assertMigrated } from '@shopflow/postgres';
