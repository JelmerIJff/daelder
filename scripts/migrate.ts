import { runMigrations } from '../src/db/admin';
import { required } from './env';

await runMigrations(required('DATABASE_OWNER_URL'));
console.log('Migrations applied.');
