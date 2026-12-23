import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/db/schema/public.ts', './src/db/schema/auth.ts'],
  out: './src/db/migrations',
  schemaFilter: ['public', 'auth'],
  dbCredentials: { url: process.env.DATABASE_OWNER_URL ?? '' },
});
