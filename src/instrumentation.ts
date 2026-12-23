/** Runs once when the Next.js server starts: refuse to run with an unsafe database role (PLAN.md 4.1). */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { assertSafeAppRole } = await import('@/db/tenant');
  await assertSafeAppRole();
}
