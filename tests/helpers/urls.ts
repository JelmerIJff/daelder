import { config } from 'dotenv';

config({ quiet: true });

/** Overridable so parallel worktrees can each run the suite against their own database. */
export const TEST_DATABASE = process.env.TEST_DATABASE ?? 'frugalbird_test';

function withDatabase(url: string | undefined, name: string): string {
  if (!url) throw new Error('Database URLs missing: copy .env.example to .env');
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** The role URLs pointed at the throwaway test database. */
export function testRoleUrls() {
  return {
    superuserUrl: process.env.DATABASE_SUPERUSER_URL ?? '',
    ownerUrl: withDatabase(process.env.DATABASE_OWNER_URL, TEST_DATABASE),
    appUrl: withDatabase(process.env.DATABASE_APP_URL, TEST_DATABASE),
    authUrl: withDatabase(process.env.DATABASE_AUTH_URL, TEST_DATABASE),
    backupUrl: withDatabase(process.env.DATABASE_BACKUP_URL, TEST_DATABASE),
  };
}
