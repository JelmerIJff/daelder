'use server';

import { getAuth } from '@/lib/auth';
import { listMyAdministrationsCached, requireSession } from '@/lib/session';

export type ChooseResult = { ok: true } | { ok: false; error: string };

/** Makes an administration the active one of this session, after checking the membership. */
export async function chooseAdministration(administrationId: string): Promise<ChooseResult> {
  const session = await requireSession();
  const mine = await listMyAdministrationsCached(session.user.id);
  if (!mine.some((a) => a.id === administrationId)) {
    return { ok: false, error: 'Je hebt geen toegang tot deze administratie.' };
  }
  const ctx = await getAuth().$context;
  await ctx.internalAdapter.updateSession(session.session.token, { activeAdministrationId: administrationId });
  return { ok: true };
}
