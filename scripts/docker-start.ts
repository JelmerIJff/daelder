import { bootstrapDatabase, runMigrations } from '../src/db/admin';
import { required, roleUrls } from './env';

// Runs before the server starts in the container: roles and database (only when a superuser URL is
// given, as in docker-compose.prod.yml), then the migrations under the owner role.
if (process.env.DATABASE_SUPERUSER_URL) {
  await bootstrapDatabase(roleUrls());
  console.log('Roles and database are in place.');
}
await runMigrations(required('DATABASE_OWNER_URL'));
console.log('Migrations applied.');
