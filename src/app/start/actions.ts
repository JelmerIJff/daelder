'use server';

import type { LegalForm } from '@/core/legal-forms';
import { validatePartners } from '@/core/partners';
import { VAT_PERIODS, type VatPeriod } from '@/core/vat-period';
import { type ActionResult, runAction } from '@/lib/action';
import { blank } from '@/lib/company-input';
import { partnersFromRows } from '@/lib/partner-input';
import { requireActionCtx } from '@/lib/session';
import { completeOnboarding } from '@/services/administration';
import { VatSettingError } from '@/services/vat-period';
import { vatRefusal } from './vat-choices';

export interface SetupValues {
  legalForm: string;
  /** A value of VAT_CHOICES. */
  vatPeriod: string;
  /** With the answer `kor`: the first day the scheme applies, or empty from the start of the books (B273). */
  korFrom: string;
  name: string;
  bookkeepingStartDate: string;
  /** Only sent along for a vof or maatschap. */
  partners: { name: string; percentage: string }[];
}

export type SetupField = 'name' | 'legalForm' | 'vatPeriod' | 'korFrom' | 'bookkeepingStartDate';

/** `field` is the field of the setup screen that was refused. */
export type SetupResult = ActionResult & { field?: SetupField };

export async function completeSetup(values: SetupValues): Promise<SetupResult> {
  const ctx = await requireActionCtx();
  const refusal = vatRefusal(values.vatPeriod);
  const kor = values.vatPeriod === 'kor';
  if (refusal || (!kor && !(VAT_PERIODS as readonly string[]).includes(values.vatPeriod))) {
    return { ok: false, error: refusal ?? 'Kies of je btw-aangifte doet.', field: 'vatPeriod' };
  }
  const partners = values.legalForm === 'partnership' ? partnersFromRows(values.partners) : undefined;
  const partnerErrors = partners ? validatePartners(partners) : [];
  if (partnerErrors.length > 0) return { ok: false, error: partnerErrors.join(' ') };
  let refused: VatSettingError['about'] | undefined;
  const result = await runAction(async () => {
    // The company details are asked on the first invoice. Left out here, so stored values stay.
    await completeOnboarding(ctx, {
      // The service refuses a legal form that is not supported.
      legalForm: values.legalForm as LegalForm,
      name: values.name,
      ...(kor ? { korFrom: blank(values.korFrom) } : { vatPeriod: values.vatPeriod as VatPeriod }),
      ...(partners ? { partners } : {}),
      bookkeepingStartDate: blank(values.bookkeepingStartDate),
    }).catch((e: unknown) => {
      if (e instanceof VatSettingError) refused = e.about;
      throw e;
    });
    return undefined;
  });
  if (result.ok || result.code !== 'validation') return result;
  const about = (field: SetupField) => result.details?.some((d) => d.message.startsWith(`${field}:`));
  const field = (['name', 'legalForm', 'vatPeriod', 'korFrom', 'bookkeepingStartDate'] as const).find(about);
  // Without the scheme the screen has no field for a day that is stored; such a refusal comes from the start date.
  return { ...result, field: field ?? (refused === 'vatExemptFrom' ? (kor ? 'korFrom' : 'bookkeepingStartDate') : refused) };
}
