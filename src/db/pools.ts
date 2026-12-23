import { Pool } from 'pg';
import { env } from '@/env';

// pg returns bigint (int8) as string by default; amounts are cents within the safe integer range.
import pg from 'pg';
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`bigint out of safe range: ${v}`);
  return n;
});
// Keep dates as 'YYYY-MM-DD' strings.
pg.types.setTypeParser(1082, (v) => v);

const globalPools = globalThis as unknown as { __frugalbirdAppPool?: Pool; __frugalbirdAuthPool?: Pool };

/** The application pool (role frugalbird_app). Only src/db/tenant.ts may use it. */
export function appPool(): Pool {
  globalPools.__frugalbirdAppPool ??= new Pool({ connectionString: env().DATABASE_APP_URL, max: 10 });
  return globalPools.__frugalbirdAppPool;
}

/** The Better Auth pool (role frugalbird_auth): schema auth only. */
export function authPool(): Pool {
  globalPools.__frugalbirdAuthPool ??= new Pool({ connectionString: env().DATABASE_AUTH_URL, max: 5 });
  return globalPools.__frugalbirdAuthPool;
}

export async function closePools(): Promise<void> {
  await Promise.all([globalPools.__frugalbirdAppPool?.end(), globalPools.__frugalbirdAuthPool?.end()]);
  globalPools.__frugalbirdAppPool = undefined;
  globalPools.__frugalbirdAuthPool = undefined;
}
