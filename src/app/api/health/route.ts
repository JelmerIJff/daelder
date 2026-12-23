import { assertSafeAppRole } from '@/db/tenant';

export const dynamic = 'force-dynamic';

/** Liveness for Docker: the database answers and the app role is still safe (PLAN.md 4.1). No data. */
export async function GET(): Promise<Response> {
  try {
    await assertSafeAppRole();
    return Response.json({ status: 'ok' });
  } catch {
    return Response.json({ status: 'error' }, { status: 503 });
  }
}
