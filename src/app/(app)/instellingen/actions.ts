'use server';

import { revalidatePath } from 'next/cache';
import { type ActionResult, runAction } from '@/lib/action';
import { requireSessionCtx } from '@/lib/session';
import { ServiceError } from '@/services/context';
import { updateAdministration } from '@/services/administration';
import { removeLogo, uploadLogo } from '@/services/settings';
import { setInvoiceNumbering } from '@/services/sales-invoices';

export interface CompanyValues {
  name: string;
  legalName: string;
  addressLine1: string;
  addressLine2: string;
  postalCode: string;
  city: string;
  countryCode: string;
  kvkNumber: string;
  vatId: string;
  iban: string;
  email: string;
  phone: string;
  defaultPaymentTermDays: string;
  invoiceFooter: string;
}

const blank = (s: string): string | null => {
  const t = s.trim();
  return t === '' ? null : t;
};
const compact = (s: string): string | null => {
  const t = s.replace(/[\s.]/g, '').toUpperCase();
  return t === '' ? null : t;
};

export async function saveCompany(values: CompanyValues): Promise<ActionResult> {
  const ctx = await requireSessionCtx();
  const result = await runAction(async () => {
    const kvk = blank(values.kvkNumber);
    if (kvk !== null && !/^\d{8}$/.test(kvk)) throw new ServiceError('validation', 'Een KVK-nummer bestaat uit 8 cijfers.');
    const vatId = compact(values.vatId);
    if (vatId !== null && !/^[A-Z]{2}[0-9A-Z+*]{2,13}$/.test(vatId)) throw new ServiceError('validation', 'Ongeldig btw-id, bijvoorbeeld NL123456789B01.');
    const iban = compact(values.iban);
    if (iban !== null && !/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) throw new ServiceError('validation', 'Ongeldig IBAN.');
    const email = blank(values.email);
    if (email !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ServiceError('validation', 'Ongeldig e-mailadres.');
    const term = Number(values.defaultPaymentTermDays);
    if (!Number.isInteger(term) || term < 0 || term > 365) throw new ServiceError('validation', 'De betaaltermijn is een aantal dagen tussen 0 en 365.');
    const country = values.countryCode.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) throw new ServiceError('validation', 'Het land is een code van 2 letters, bijvoorbeeld NL.');
    await updateAdministration(ctx, {
      name: values.name,
      legalName: blank(values.legalName),
      addressLine1: blank(values.addressLine1),
      addressLine2: blank(values.addressLine2),
      postalCode: blank(values.postalCode),
      city: blank(values.city),
      countryCode: country,
      kvkNumber: kvk,
      vatId,
      iban,
      email,
      phone: blank(values.phone),
      defaultPaymentTermDays: term,
      invoiceFooter: blank(values.invoiceFooter),
    });
    return undefined;
  });
  if (result.ok) revalidatePath('/', 'layout');
  return result;
}

export async function saveNumbering(values: { format: string; nextValue: string; includeNextValue: boolean }): Promise<ActionResult<{ nextNumber: string }>> {
  const ctx = await requireSessionCtx();
  const result = await runAction(async () => {
    const input: { format: string; nextValue?: number } = { format: values.format.trim() };
    if (values.includeNextValue) {
      const n = Number(values.nextValue);
      if (!Number.isInteger(n) || n < 1) throw new ServiceError('validation', 'Het eerstvolgende nummer is een geheel getal vanaf 1.');
      input.nextValue = n;
    }
    const r = await setInvoiceNumbering(ctx, input);
    return { nextNumber: r.nextNumber };
  });
  if (result.ok) revalidatePath('/instellingen');
  return result;
}

export async function uploadLogoAction(formData: FormData): Promise<ActionResult> {
  const ctx = await requireSessionCtx();
  const file = formData.get('logo');
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: 'Kies eerst een bestand.' };
  const result = await runAction(async () => {
    await uploadLogo(ctx, { filename: file.name, mimeType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
    return undefined;
  });
  if (result.ok) revalidatePath('/instellingen');
  return result;
}

export async function removeLogoAction(): Promise<ActionResult> {
  const ctx = await requireSessionCtx();
  const result = await runAction(async () => {
    await removeLogo(ctx);
    return undefined;
  });
  if (result.ok) revalidatePath('/instellingen');
  return result;
}
