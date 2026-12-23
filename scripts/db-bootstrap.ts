import { bootstrapDatabase } from '../src/db/admin';
import { roleUrls } from './env';

await bootstrapDatabase(roleUrls());
console.log('Roles and database are in place.');
