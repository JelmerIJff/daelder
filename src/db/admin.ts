import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import pg from 'pg';
import * as schema from './schema/public';

/**
 * Database administration: bootstrap (superuser), migrations and seed (owner role).
 * Never imported by the application runtime.
 */

export interface RoleUrls {
  superuserUrl: string;
  ownerUrl: string;
  appUrl: string;
  authUrl: string;
  backupUrl: string;
}

function credentials(url: string) {
  const u = new URL(url);
  return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1) };
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Creates the four roles and the database. Idempotent. Roles are cluster-wide. */
export async function bootstrapDatabase(urls: RoleUrls): Promise<void> {
  const su = new pg.Client({ connectionString: urls.superuserUrl });
  await su.connect();
  try {
    const roles: [string, string, string][] = [
      [urls.ownerUrl, 'owner', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS'],
      [urls.appUrl, 'app', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'],
      [urls.authUrl, 'auth', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'],
      [urls.backupUrl, 'backup', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS'],
    ];
    for (const [url, , attrs] of roles) {
      const { user, password } = credentials(url);
      const exists = await su.query('select 1 from pg_roles where rolname = $1', [user]);
      const verb = exists.rowCount ? 'ALTER' : 'CREATE';
      await su.query(`${verb} ROLE ${ident(user)} WITH ${attrs} PASSWORD ${literal(password)}`);
    }
    const { database, user: owner } = credentials(urls.ownerUrl);
    const db = await su.query('select 1 from pg_database where datname = $1', [database]);
    if (!db.rowCount) await su.query(`CREATE DATABASE ${ident(database)} OWNER ${ident(owner)}`);
    for (const url of [urls.appUrl, urls.authUrl, urls.backupUrl]) {
      await su.query(`GRANT CONNECT ON DATABASE ${ident(database)} TO ${ident(credentials(url).user)}`);
    }
  } finally {
    await su.end();
  }
}

export async function dropDatabase(superuserUrl: string, database: string): Promise<void> {
  const su = new pg.Client({ connectionString: superuserUrl });
  await su.connect();
  try {
    await su.query(`DROP DATABASE IF EXISTS ${ident(database)} WITH (FORCE)`);
  } finally {
    await su.end();
  }
}

export async function runMigrations(ownerUrl: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: path.resolve(import.meta.dirname, 'migrations') });
  } finally {
    await pool.end();
  }
}

export function ownerDb(ownerUrl: string) {
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 2 });
  return { db: drizzle(pool, { schema }), close: () => pool.end() };
}
