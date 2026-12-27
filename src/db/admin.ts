import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readFile } from 'node:fs/promises';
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
  /** Only when the management link is on (docs/beheerkoppeling.md); without it that role is not made. */
  managementUrl?: string;
}

function credentials(url: string) {
  // Not the error of URL itself: that one holds the whole text, with the password, and would end up in the log.
  if (!URL.canParse(url)) throw new Error('A database URL is not valid. Letters and digits are fine in its password, other characters must be percent-encoded');
  const u = new URL(url);
  return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1) };
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Creates the roles and the database. Idempotent. Roles are cluster-wide. */
export async function bootstrapDatabase(urls: RoleUrls): Promise<void> {
  if (urls.managementUrl) {
    // The role below gets a new password and loses its rights, so it may not be one that does something else.
    const { user } = credentials(urls.managementUrl);
    const others = [urls.superuserUrl, urls.ownerUrl, urls.appUrl, urls.authUrl, urls.backupUrl].map((u) => credentials(u).user);
    if (!user || others.includes(user)) throw new Error('DATABASE_MANAGEMENT_URL needs a database user of its own');
  }
  const su = new pg.Client({ connectionString: urls.superuserUrl });
  await su.connect();
  try {
    // Two at the same time would change the same role; the lock goes with the connection.
    await su.query(`set lock_timeout = '60s'`);
    await su.query(`select pg_advisory_lock(hashtext('daelder bootstrap'))`);
    const roles: [string, string, string][] = [
      [urls.ownerUrl, 'owner', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS'],
      [urls.appUrl, 'app', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'],
      [urls.authUrl, 'auth', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'],
      [urls.backupUrl, 'backup', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS'],
      ...(urls.managementUrl ? [[urls.managementUrl, 'management', 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 20'] as [string, string, string]] : []),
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
    for (const url of [urls.appUrl, urls.authUrl, urls.backupUrl, ...(urls.managementUrl ? [urls.managementUrl] : [])]) {
      await su.query(`GRANT CONNECT ON DATABASE ${ident(database)} TO ${ident(credentials(url).user)}`);
    }
  } finally {
    await su.end();
  }
}

/** All that the role of the management link may do (0025_management.sql). */
export const MANAGEMENT_FUNCTIONS = [
  'app.management_create(text, text, text, text, text, jsonb, jsonb)',
  'app.management_set_read_only(text, uuid, boolean)',
  'app.management_delete(text, uuid, integer)',
  'app.management_files_deleted(uuid)',
  'app.management_status(uuid)',
];

/** Everybody who may run a function of the management link, apart from the owner. */
export const MANAGEMENT_GRANTEES = `
  select distinct r.rolname as role from pg_proc p join pg_namespace n on n.oid = p.pronamespace cross join lateral aclexplode(p.proacl) a join pg_roles r on r.oid = a.grantee
   where n.nspname = 'app' and p.proname like 'management\\_%' and a.grantee <> p.proowner order by 1`;

/** After the migrations. A migration cannot do this: most installations do not have the role. */
export async function grantManagement(ownerUrl: string, managementUrl: string): Promise<void> {
  const { user } = credentials(managementUrl);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    if (!(await owner.query('select 1 from pg_roles where rolname = $1', [user])).rowCount) throw new Error(`The database user ${user} of DATABASE_MANAGEMENT_URL does not exist`);
    await revokeOthers(owner, user);
    await owner.query(`GRANT USAGE ON SCHEMA app TO ${ident(user)}`);
    await owner.query(`GRANT EXECUTE ON FUNCTION ${MANAGEMENT_FUNCTIONS.join(', ')} TO ${ident(user)}`);
  } finally {
    await owner.end();
  }
}

/** The management link is off: a user it had before keeps nothing, also when its password is known to somebody. */
export async function revokeManagement(ownerUrl: string): Promise<void> {
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await revokeOthers(owner);
  } finally {
    await owner.end();
  }
}

async function revokeOthers(owner: pg.Client, except?: string): Promise<void> {
  for (const { role } of (await owner.query<{ role: string }>(MANAGEMENT_GRANTEES)).rows) {
    if (role === except) continue;
    await owner.query(`REVOKE ALL ON FUNCTION ${MANAGEMENT_FUNCTIONS.join(', ')} FROM ${ident(role)}`);
    await owner.query(`REVOKE USAGE ON SCHEMA app FROM ${ident(role)}`);
  }
}

/** Refuses to start the management link under a role that can do more than its functions, such as the owner or the app. */
export async function assertSafeManagementRole(db: Pick<pg.Pool, 'query'>): Promise<void> {
  const r = await db.query<{ powerful: boolean; tables: number; functions: number }>(
    `select r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb or exists (select 1 from pg_auth_members m where m.member = r.oid) as powerful,
            (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname in ('public', 'auth', 'drizzle') and c.relkind in ('r', 'p', 'v', 'm')
                and (c.relowner = r.oid or has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') or has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE'))) as tables,
            (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'app' and has_schema_privilege(n.oid, 'USAGE') and p.oid::regprocedure::text = any ($1) and has_function_privilege(p.oid, 'EXECUTE')) as functions
       from pg_roles r where r.rolname = current_user`,
    [MANAGEMENT_FUNCTIONS.map((f) => f.replaceAll(', ', ','))],
  );
  const role = r.rows[0]!;
  if (role.powerful || role.tables > 0) throw new Error('The database user of DATABASE_MANAGEMENT_URL has more rights than the management link may have.');
  if (role.functions !== MANAGEMENT_FUNCTIONS.length) throw new Error('The database is not ready for the management link. Start the app first, with DATABASE_MANAGEMENT_URL set.');
}

/** A role that owns nothing and cannot log in, for the grants in a backup of a server that had the management link. */
export async function ensureRoles(superuserUrl: string, roles: readonly string[]): Promise<void> {
  const su = new pg.Client({ connectionString: superuserUrl });
  await su.connect();
  try {
    await su.query(`select pg_advisory_lock(hashtext('daelder bootstrap'))`);
    for (const role of roles) if (!(await su.query('select 1 from pg_roles where rolname = $1', [role])).rowCount) await su.query(`CREATE ROLE ${ident(role)} WITH NOLOGIN`);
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

const MIGRATIONS_FOLDER = path.resolve(import.meta.dirname, 'migrations');

/** Runs what is pending, all in one transaction: when one migration fails, the database stays as it was. */
export async function runMigrations(ownerUrl: string, migrationsFolder = MIGRATIONS_FOLDER): Promise<void> {
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder });
  } finally {
    await pool.end();
  }
}

/**
 * The last migration that ran and the newest one there is, or null when there is nothing to do: the
 * database is empty or up to date. Uses the same rule as drizzle: what is newer than the last one that ran.
 */
export async function pendingMigrations(ownerUrl: string, migrationsFolder = MIGRATIONS_FOLDER): Promise<{ from: string; to: string } | null> {
  const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as { entries: { when: number; tag: string }[] };
  const newest = journal.entries.at(-1);
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const table = await client.query<{ ok: boolean }>(`select to_regclass('drizzle.__drizzle_migrations') is not null as ok`);
    if (!table.rows[0]?.ok) return null;
    const last = await client.query<{ at: string | null }>('select max(created_at)::text as at from drizzle.__drizzle_migrations');
    const at = last.rows[0]?.at;
    if (!at || !newest || newest.when <= Number(at)) return null;
    return { from: journal.entries.find((e) => e.when === Number(at))?.tag ?? at, to: newest.tag };
  } finally {
    await client.end();
  }
}

export function ownerDb(ownerUrl: string) {
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 2 });
  return { db: drizzle(pool, { schema }), close: () => pool.end() };
}
