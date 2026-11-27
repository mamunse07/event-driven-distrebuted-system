import { withFileSecrets } from '@shopflow/service-kit';
import { pathToFileURL } from 'node:url';
import { createMigrator } from '@shopflow/postgres';

// Runner moved to @shopflow/postgres in Part 10; the migrations stay with the service.
export const migrate = createMigrator({ migrationsDir: new URL('./migrations/', import.meta.url) });

/**
 * Part 28.4: the schema this release NEEDS. The API and the worker refuse to start until these ran
 * (assertMigrated): during a rollout the new pods stay un-ready and the old ones keep serving, instead of
 * new pods failing every checkout with "column payment_token_enc does not exist".
 */
export const REQUIRED_MIGRATIONS = ['007_payment_token_enc'];

// Run directly: npm run migrate
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate(withFileSecrets(process.env).DATABASE_URL);   // Part 31.5: DATABASE_URL_FILE in containers
}
