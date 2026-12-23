'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { type ActionResult, runAction } from '@/lib/action';
import { requireSessionCtx } from '@/lib/session';
import { parseEuro } from '@/core/money';
import { ServiceError } from '@/services/context';
import { createProduct, updateProduct } from '@/services/products';

export interface ProductValues {
  name: string;
  description: string;
  unit: string;
  price: string;
  vatCodeId: string;
  revenueAccountId: string;
}

export async function saveProduct(id: string | null, v: ProductValues): Promise<ActionResult<{ id: string }>> {
  const ctx = await requireSessionCtx();
  const result = await runAction(async () => {
    let unitPriceCents: number;
    try {
      unitPriceCents = parseEuro(v.price);
    } catch {
      throw new ServiceError('validation', 'Geen geldige prijs, bijvoorbeeld 100,00.');
    }
    if (!v.vatCodeId) throw new ServiceError('validation', 'Kies een btw-code.');
    if (!v.revenueAccountId) throw new ServiceError('validation', 'Kies een omzetrekening.');
    const data = { name: v.name, description: v.description, unit: v.unit, unitPriceCents, vatCodeId: v.vatCodeId, revenueAccountId: v.revenueAccountId };
    const p = id ? await updateProduct(ctx, { id, ...data }) : await createProduct(ctx, data);
    return { id: p.id };
  });
  if (result.ok) {
    revalidatePath('/producten');
    if (!id) redirect('/producten');
  }
  return result;
}

export async function setProductArchived(id: string, archived: boolean): Promise<ActionResult> {
  const ctx = await requireSessionCtx();
  const result = await runAction(async () => {
    await updateProduct(ctx, { id, archived });
    return undefined;
  });
  if (result.ok) revalidatePath('/producten');
  return result;
}
