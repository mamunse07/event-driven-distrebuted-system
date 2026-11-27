// @shopflow/postgres — infrastructure only (Part 5 rule): no tables, no domain.
// Extracted in Part 10 when payment-service became the THIRD copy (rule of three).
export { createPool, makeUnitOfWork, ping, DatabaseDeadlineError } from './pool.js';
export { createMigrator, assertMigrated, createIndexConcurrently } from './migrate.js';
export { measureClockSkew, createClockGuard } from './clock.js';
export { currentLsn, createCausalReader } from './replica.js';
export { checkDatabaseTls } from './tls.js';
