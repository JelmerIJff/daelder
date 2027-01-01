'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, runAction } from '@/lib/action';
import { type PriorRubrics } from '@/core/prior-figures';
import { requireActionCtx } from '@/lib/session';
import { closeFiscalYear, closeVatQuarter, getVatQuarter, setOwnVatHandled, setVatReturnFiledOn } from '@/services/closing';
import { ServiceError } from '@/services/context';
import { type CorrectionChoice, type QuarterRef, quarterSchema } from '@/services/vat-corrections';
import { closeVatSupplement } from '@/services/vat-supplement';
import type { QuarterFigures } from './return-figures';

function refresh() {
  revalidatePath('/rapporten', 'layout');
  revalidatePath('/');
}

/** The return as closing with these choices would file it (B251). Changes nothing. */
export async function previewQuarterAction(year: number, quarter: number, corrections: CorrectionChoice[]): Promise<ActionResult<QuarterFigures>> {
  const ctx = await requireActionCtx();
  return runAction(async () => {
    const { vatReturn, payableCents, roundingCents, parts, prior } = await getVatQuarter(ctx, { year, quarter, corrections });
    return { vatReturn, payableCents, roundingCents, parts, prior };
  });
}

const undecidedDetails = z.object({ correctionChoices: z.array(quarterSchema) });

/** `prior`: the figures of the previous package, for a quarter that was imported in part (B268). `undecided`: refused because these quarters still need a choice (B251). */
export async function closeQuarterAction(year: number, quarter: number, filedOn: string | null, corrections: CorrectionChoice[], prior: PriorRubrics | null): Promise<ActionResult<void> & { undecided?: QuarterRef[] }> {
  const ctx = await requireActionCtx();
  let undecided: QuarterRef[] | undefined;
  const r = await runAction(async () => {
    try {
      await closeVatQuarter(ctx, { year, quarter, filedOn: filedOn || null, corrections, ...(prior ? { prior } : {}) });
    } catch (e) {
      if (e instanceof ServiceError) undecided = undecidedDetails.safeParse(e.details).data?.correctionChoices;
      throw e;
    }
  });
  if (r.ok) refresh();
  return { ...r, undecided };
}

export async function closeSupplementAction(year: number, quarter: number): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await closeVatSupplement(ctx, { year, quarter });
  });
  if (r.ok) refresh();
  return r;
}

/** `distribution`: only in a vof or maatschap, the result per partner. */
export async function closeYearAction(year: number, distribution?: { partnerId: string; amountCents: number }[]): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await closeFiscalYear(ctx, { year, ...(distribution ? { distribution } : {}) });
  });
  if (r.ok) refresh();
  return r;
}

/** Whether the VAT of own entries in an imported quarter was dealt with (B266). */
export async function setOwnVatHandledAction(periodStart: string, handled: boolean, note: string): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await setOwnVatHandled(ctx, { periodStart, handled, note });
  });
  if (r.ok) refresh();
  return r;
}

/** Of a return or a supplement. */
export async function setFiledOnAction(vatReturnId: string, filedOn: string): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await setVatReturnFiledOn(ctx, { vatReturnId, filedOn });
  });
  if (r.ok) refresh();
  return r;
}
