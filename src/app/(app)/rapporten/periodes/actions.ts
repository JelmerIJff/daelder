'use server';

import { revalidatePath } from 'next/cache';
import { type ActionResult, runAction } from '@/lib/action';
import { requireSessionCtx } from '@/lib/session';
import { closeFiscalYear, closeVatQuarter, setVatReturnFiledOn } from '@/services/closing';

function refresh() {
  revalidatePath('/rapporten', 'layout');
  revalidatePath('/');
}

export async function closeQuarterAction(year: number, quarter: number, filedOn: string | null): Promise<ActionResult<void>> {
  const ctx = await requireSessionCtx();
  const r = await runAction(async () => {
    await closeVatQuarter(ctx, { year, quarter, filedOn: filedOn || null });
  });
  if (r.ok) refresh();
  return r;
}

export async function closeYearAction(year: number): Promise<ActionResult<void>> {
  const ctx = await requireSessionCtx();
  const r = await runAction(async () => {
    await closeFiscalYear(ctx, { year });
  });
  if (r.ok) refresh();
  return r;
}

export async function setFiledOnAction(vatReturnId: string, filedOn: string): Promise<ActionResult<void>> {
  const ctx = await requireSessionCtx();
  const r = await runAction(async () => {
    await setVatReturnFiledOn(ctx, { vatReturnId, filedOn });
  });
  if (r.ok) refresh();
  return r;
}
