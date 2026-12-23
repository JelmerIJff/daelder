import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { administrations } from '@/db/schema/public';
import { withUser } from '@/db/tenant';
import { type Ctx, notFound } from './context';
import { mutate, parseInput, read } from './run';

export const administrationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  legalName: z.string().nullable(),
  addressLine1: z.string().nullable(),
  addressLine2: z.string().nullable(),
  postalCode: z.string().nullable(),
  city: z.string().nullable(),
  countryCode: z.string(),
  kvkNumber: z.string().nullable(),
  vatId: z.string().nullable(),
  iban: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  invoiceNumberFormat: z.string(),
  defaultPaymentTermDays: z.number().int(),
  invoiceFooter: z.string().nullable(),
  vatPeriod: z.string(),
  korEnabled: z.boolean(),
  bookkeepingStartDate: z.string().nullable(),
});
export type Administration = z.infer<typeof administrationSchema>;

const columns = {
  id: administrations.id,
  name: administrations.name,
  legalName: administrations.legalName,
  addressLine1: administrations.addressLine1,
  addressLine2: administrations.addressLine2,
  postalCode: administrations.postalCode,
  city: administrations.city,
  countryCode: administrations.countryCode,
  kvkNumber: administrations.kvkNumber,
  vatId: administrations.vatId,
  iban: administrations.iban,
  email: administrations.email,
  phone: administrations.phone,
  invoiceNumberFormat: administrations.invoiceNumberFormat,
  defaultPaymentTermDays: administrations.defaultPaymentTermDays,
  invoiceFooter: administrations.invoiceFooter,
  vatPeriod: administrations.vatPeriod,
  korEnabled: administrations.korEnabled,
  bookkeepingStartDate: administrations.bookkeepingStartDate,
};

export async function getAdministration(ctx: Ctx): Promise<Administration> {
  return read(ctx, async (tx) => {
    const [row] = await tx.select(columns).from(administrations).where(eq(administrations.id, ctx.administrationId));
    if (!row) throw notFound('Administratie');
    return row;
  });
}

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

export const updateAdministrationInput = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    legalName: optionalText(200),
    addressLine1: optionalText(200),
    addressLine2: optionalText(200),
    postalCode: optionalText(20),
    city: optionalText(100),
    countryCode: z.string().regex(/^[A-Z]{2}$/).optional(),
    kvkNumber: z.string().regex(/^\d{8}$/).nullable().optional(),
    vatId: z.string().regex(/^[A-Z]{2}[0-9A-Z+*.]{2,13}$/).nullable().optional(),
    iban: z.string().regex(/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/).nullable().optional(),
    email: z.email().nullable().optional(),
    phone: optionalText(40),
    invoiceNumberFormat: z.string().includes('{nnnn}').max(40).optional(),
    defaultPaymentTermDays: z.number().int().min(0).max(365).optional(),
    invoiceFooter: optionalText(1000),
    bookkeepingStartDate: z.iso.date().nullable().optional(),
  })
  .strict();

export async function updateAdministration(ctx: Ctx, input: z.input<typeof updateAdministrationInput>): Promise<Administration> {
  const data = parseInput(updateAdministrationInput, input);
  return mutate(ctx, { action: 'administration.update', entityType: 'administration', input: data }, async (tx) => {
    const [row] = await tx.update(administrations).set(data).where(eq(administrations.id, ctx.administrationId)).returning(columns);
    if (!row) throw notFound('Administratie');
    return { result: row, entityId: row.id, summary: { fields: Object.keys(data) } };
  });
}

/** The administrations the user is a member of (for choosing one after login). */
export async function listMyAdministrations(userId: string): Promise<{ id: string; name: string }[]> {
  return withUser(userId, (tx) =>
    tx.select({ id: administrations.id, name: administrations.name }).from(administrations).orderBy(administrations.name),
  );
}
