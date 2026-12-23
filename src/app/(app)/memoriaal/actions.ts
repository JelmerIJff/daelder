'use server';

import { revalidatePath } from 'next/cache';
import { type ActionResult, runAction } from '@/lib/action';
import { requireSessionCtx } from '@/lib/session';
import { type ManualEntryLineInput, createManualEntryDraft, deleteManualEntryDraft, postManualEntry, reverseManualEntry, updateManualEntryDraft } from '@/services/manual-entries';

export interface EntryValues {
  date: string;
  description: string;
  lines: ManualEntryLineInput[];
}

/** Creates (no id) or updates a draft; returns its id. */
export async function saveEntryDraft(id: string | null, values: EntryValues): Promise<ActionResult<{ id: string }>> {
  const ctx = await requireSessionCtx();
  const r = await runAction(async () => {
    const e = id ? await updateManualEntryDraft(ctx, { id, ...values }) : await createManualEntryDraft(ctx, values);
    return { id: e.id };
  });
  if (r.ok) revalidatePath('/memoriaal');
  return r;
}

export async function deleteEntryDraft(id: string): Promise<ActionResult<void>> {
  const ctx = await requireSessionCtx();
  const r = await runAction(async () => {
    await deleteManualEntryDraft(ctx, { id });
  });
  if (r.ok) revalidatePath('/memoriaal');
  return r;
}

export async function postEntry(id: string): Promise<ActionResult<{ warnings: { code: string; message: string }[] }>> {
  const ctx = await requireSessionCtx();
  const r = await runAction(async () => {
    const e = await postManualEntry(ctx, { id });
    return { warnings: e.warnings };
  });
  if (r.ok) {
    revalidatePath('/memoriaal');
    revalidatePath('/rapporten', 'layout');
  }
  return r;
}

export async function reverseEntry(id: string, date: string): Promise<ActionResult<{ reversedOn: string | null }>> {
  const ctx = await requireSessionCtx();
  const r = await runAction(async () => {
    const e = await reverseManualEntry(ctx, { id, date });
    return { reversedOn: e.reversedOn };
  });
  if (r.ok) {
    revalidatePath('/memoriaal');
    revalidatePath('/rapporten', 'layout');
  }
  return r;
}
