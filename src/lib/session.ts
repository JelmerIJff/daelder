import { cache } from 'react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getAuth } from '@/lib/auth';
import { type Ctx, newRequestId } from '@/services/context';
import { listMyAdministrations } from '@/services/administration';
import { type AccessSession } from '@/services/access';
import { type OwnerSession, getMyRole } from '@/services/members';
import { type Action, can } from '@/services/permissions';

/** The Better Auth session of the current request, or null. Deduplicated per request. */
export const getSession = cache(async () => getAuth().api.getSession({ headers: await headers() }));

/** Redirects to /login without a session. */
export async function requireSession() {
  const session = await getSession();
  if (!session) redirect('/login');
  return session;
}

/**
 * Ctx for server components and server actions. Redirects to /login without a session and to
 * /administratie-kiezen without an active administration (or when the user is no longer a member).
 */
export async function requireSessionCtx(): Promise<Ctx> {
  const session = await requireSession();
  const active = (session.session as { activeAdministrationId?: string | null }).activeAdministrationId;
  if (!active) redirect('/administratie-kiezen');
  const mine = await listMyAdministrationsCached(session.user.id);
  if (!mine.some((a) => a.id === active)) redirect('/administratie-kiezen');
  return { userId: session.user.id, administrationId: active, source: 'ui', requestId: newRequestId() };
}

export const listMyAdministrationsCached = cache((userId: string) => listMyAdministrations(userId));

/** The session of this request for "Mijn toegang". Redirects to /login without a session. */
export async function requireAccessSession(): Promise<AccessSession> {
  const { session } = await requireSession();
  return { id: session.id, userId: session.userId, createdAt: new Date(session.createdAt) };
}

/** The session of this request with its token, for changing who has access. Redirects to /login without a session. */
export async function requireOwnerSession(): Promise<OwnerSession> {
  const { session } = await requireSession();
  return { token: session.token, createdAt: new Date(session.createdAt) };
}

/** The role of the user in the active administration, once per request. For the screens: see `useCan` for client components. */
export const getSessionRole = cache(async () => getMyRole(await requireSessionCtx()));

/** Whether a server component shows something. The services refuse by themselves. */
export const sessionCan = async (action: Action): Promise<boolean> => can(await getSessionRole(), action);
