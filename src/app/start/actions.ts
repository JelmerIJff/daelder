'use server';

import type { DutchLegalForm } from '@/core/legal-forms';
import { validatePartners } from '@/core/partners';
import { VAT_PERIODS, type VatPeriod } from '@/core/vat-period';
import { type ActionResult, runAction } from '@/lib/action';
import { blank } from '@/lib/company-input';
import { partnersFromRows } from '@/lib/partner-input';
import { requireActionCtx } from '@/lib/session';
import { completeOnboarding } from '@/services/administration';
import { getVatPeriod } from '@/services/vat-period';
import { vatRefusal } from './vat-choices';

export interface SetupValues {
  legalForm: string;
  /** A value of VAT_CHOICES. */
  vatPeriod: string;
  name: string;
  bookkeepingStartDate: string;
  /** Only sent along for a vof or maatschap. */
  partners: { name: string; percentage: string }[];
}

export type SetupField = 'name' | 'legalForm' | 'vatPeriod' | 'bookkeepingStartDate';

/** `field` is the field of the setup screen that was refused. */
export type SetupResult = ActionResult & { field?: SetupField };

export async function completeSetup(values: SetupValues): Promise<SetupResult> {
  const ctx = await requireActionCtx();
  const refusal = vatRefusal(values.vatPeriod);
  if (refusal || !(VAT_PERIODS as readonly string[]).includes(values.vatPeriod)) {
    return { ok: false, error: refusal ?? 'Kies of je btw-aangifte doet.', field: 'vatPeriod' };
  }
  const vatPeriod = values.vatPeriod as VatPeriod;
  const partners = values.legalForm === 'partnership' ? partnersFromRows(values.partners) : undefined;
  const partnerErrors = partners ? validatePartners(partners) : [];
  if (partnerErrors.length > 0) return { ok: false, error: partnerErrors.join(' ') };
  const changesVatPeriod = vatPeriod !== (await getVatPeriod(ctx));
  const result = await runAction(async () => {
    // The company details are asked on the first invoice. Left out here, so stored values stay.
    await completeOnboarding(ctx, {
      // The service refuses a legal form that is not supported.
      legalForm: values.legalForm as DutchLegalForm,
      name: values.name,
      vatPeriod,
      ...(partners ? { partners } : {}),
      bookkeepingStartDate: blank(values.bookkeepingStartDate),
    });
    return undefined;
  });
  if (result.ok || result.code !== 'validation') return result;
  const about = (field: SetupField) => result.details?.some((d) => d.message.startsWith(`${field}:`));
  const field = (['name', 'legalForm', 'vatPeriod', 'bookkeepingStartDate'] as const).find(about);
  // A refused change of the choice for VAT returns has no field in its details.
  return { ...result, field: field ?? (changesVatPeriod && !result.details?.length ? 'vatPeriod' : undefined) };
}
