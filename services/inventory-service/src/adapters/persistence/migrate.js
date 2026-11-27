import { withFileSecrets } from '@shopflow/service-kit';
import { pathToFileURL } from 'node:url';
import { createMigrator } from '@shopflow/postgres';

// Runner moved to @shopflow/postgres in Part 10; the migrations stay with the service.
export const migrate = createMigrator({ migrationsDir: new URL('./migrations/', import.meta.url) });

// Run directly: npm run migrate
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate(withFileSecrets(process.env).DATABASE_URL);   // Part 31.5: DATABASE_URL_FILE in containers
}
