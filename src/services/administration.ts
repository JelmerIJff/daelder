import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { EXTRA_LANGUAGES } from '@/core/invoice-language';
import { vatSettingWithKor } from '@/core/kor';
import { legalFormProfile } from '@/core/legal-form-profiles';
import { SUPPORTED_LEGAL_FORMS } from '@/core/legal-forms';
import { VAT_PERIODS, type VatPeriod } from '@/core/vat-period';
import { administrations } from '@/db/schema/public';
import { BIC_PATTERN } from '@/lib/company-input';
import { withUser } from '@/db/tenant';
import { type Tx } from '@/db/types';
import { type Ctx, notFound, ServiceError } from './context';
import { applyLegalForm, hasBookings } from './legal-form';
import { applyPartners, newPartnersInput } from './partners';
import { checkedPaymentLink } from './payment-link';
import { mutate, parseInput, read } from './run';
import { changeVatPeriod, checkVatExemptFrom } from './vat-period';

export const administrationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  legalForm: z.enum(SUPPORTED_LEGAL_FORMS),
  legalName: z.string().nullable(),
  addressLine1: z.string().nullable(),
  addressLine2: z.string().nullable(),
  postalCode: z.string().nullable(),
  city: z.string().nullable(),
  countryCode: z.string(),
  kvkNumber: z.string().nullable(),
  vatId: z.string().nullable(),
  iban: z.string().nullable(),
  /** The BIC and the name of the bank are printed with the IBAN on invoices to another country (B194). */
  bic: z.string().nullable(),
  bankName: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  invoiceNumberFormat: z.string(),
  defaultPaymentTermDays: z.number().int(),
  invoiceFooter: z.string().nullable(),
  invoiceLanguages: z.array(z.enum(EXTRA_LANGUAGES)).describe('Talen voor facturen die naast Nederlands (nl) aanstaan.'),
  /** Without one for a language, its invoices print invoiceFooter. */
  invoiceFooters: z.partialRecord(z.enum(EXTRA_LANGUAGES), z.string()).describe('Eigen voettekst per taal. Zonder eigen voettekst geldt invoiceFooter.'),
  /** A SEPA QR code on final invoices (B193). */
  paymentQr: z.boolean(),
  /** With fields that are filled in per invoice (B223). */
  paymentLink: z.string().nullable().describe('Vaste link om online te betalen, met invulvelden. Komt op elke nieuwe factuur zonder eigen betaallink.'),
  customerNumberOnInvoice: z.boolean(),
  /** `none`: no VAT returns, so no VAT in the books (B82). */
  vatPeriod: z.enum(VAT_PERIODS),
  vatExemptFrom: z.string().nullable().describe('De eerste dag vanaf wanneer de administratie geen btw-aangifte meer doet, bijvoorbeeld door de kleineondernemersregeling. Vanaf die dag wordt zonder btw geboekt: de btw hoort bij de kosten en facturen hebben geen btw. Null als dat niet speelt. De gebruiker wijzigt dit in de app, bij Instellingen.'),
  /** An invoice without VAT for a return says that the exemption of the small businesses scheme applies (B274). */
  korNoteOnInvoice: z.boolean(),
  korEnabled: z.boolean(),
  bookkeepingStartDate: z.string().nullable(),
  readOnlySince: z.string().optional().describe('Alleen als de administratie op alleen-lezen staat: sinds wanneer. Lezen en exporteren kan dan nog, wijzigen niet.'),
});
export type Administration = z.infer<typeof administrationSchema>;

const columns = {
  id: administrations.id,
  name: administrations.name,
  legalForm: administrations.legalForm,
  legalName: administrations.legalName,
  addressLine1: administrations.addressLine1,
  addressLine2: administrations.addressLine2,
  postalCode: administrations.postalCode,
  city: administrations.city,
  countryCode: administrations.countryCode,
  kvkNumber: administrations.kvkNumber,
  vatId: administrations.vatId,
  iban: administrations.iban,
  bic: administrations.bic,
  bankName: administrations.bankName,
  email: administrations.email,
  phone: administrations.phone,
  invoiceNumberFormat: administrations.invoiceNumberFormat,
  defaultPaymentTermDays: administrations.defaultPaymentTermDays,
  invoiceFooter: administrations.invoiceFooter,
  invoiceLanguages: administrations.invoiceLanguages,
  invoiceFooters: administrations.invoiceFooters,
  paymentQr: administrations.paymentQr,
  paymentLink: administrations.paymentLink,
  customerNumberOnInvoice: administrations.customerNumberOnInvoice,
  vatPeriod: administrations.vatPeriod,
  vatExemptFrom: administrations.vatExemptFrom,
  korNoteOnInvoice: administrations.korNoteOnInvoice,
  korEnabled: administrations.korEnabled,
  bookkeepingStartDate: administrations.bookkeepingStartDate,
};

export async function getAdministration(ctx: Ctx): Promise<Administration> {
  return read(ctx, async (tx, { readOnlySince }) => {
    const [row] = await tx.select(columns).from(administrations).where(eq(administrations.id, ctx.administrationId));
    if (!row) throw notFound('Administratie');
    return readOnlySince ? { ...row, readOnlySince } : row;
  });
}

/** The longest invoice footer. */
const FOOTER_MAX = 1000;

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
    bic: z.string().regex(BIC_PATTERN).nullable().optional(),
    bankName: optionalText(100),
    email: z.email().nullable().optional(),
    phone: optionalText(40),
    defaultPaymentTermDays: z.number().int().min(0).max(365).optional(),
    invoiceFooter: optionalText(FOOTER_MAX),
    /** All that are on. */
    invoiceLanguages: z.array(z.enum(EXTRA_LANGUAGES)).transform((on) => EXTRA_LANGUAGES.filter((l) => on.includes(l))).optional(),
    /** Only the languages given are changed; empty or null removes one. */
    invoiceFooters: z.partialRecord(z.enum(EXTRA_LANGUAGES), z.string().trim().max(FOOTER_MAX).nullable()).optional(),
    paymentQr: z.boolean().optional(),
    /** Null or empty removes it (B223). */
    paymentLink: optionalText(2000),
    customerNumberOnInvoice: z.boolean().optional(),
    korNoteOnInvoice: z.boolean().optional(),
    bookkeepingStartDate: z.iso.date().nullable().optional(),
    /** Whether VAT returns are filed; fixed after the first booking (B82). */
    vatPeriod: z.enum(VAT_PERIODS).optional(),
    /** The first day without a VAT return any more, the first day of a quarter (B270); null removes it. */
    vatExemptFrom: z.iso.date().nullable().optional(),
  })
  .strict();

interface VatChange {
  vatPeriod?: VatPeriod;
  vatExemptFrom?: string | null;
  bookkeepingStartDate?: string | null;
}

/**
 * Applies a change of the choice for VAT returns (B82), checks the day they stop (B270) and the start of the books next to
 * it, and returns what to store. The caller holds the period guard when the choice or the day changes.
 */
async function applyVatChange<T extends VatChange>(tx: Tx, administrationId: string, change: T): Promise<T> {
  if (change.vatPeriod) await changeVatPeriod(tx, administrationId, change.vatPeriod);
  // Without returns at all there is no day on which they stop.
  const next = change.vatPeriod === 'none' && change.vatExemptFrom === undefined ? { ...change, vatExemptFrom: null } : change;
  if (next.vatExemptFrom !== undefined || next.bookkeepingStartDate !== undefined) {
    const [current] = await tx
      .select({ vatPeriod: administrations.vatPeriod, vatExemptFrom: administrations.vatExemptFrom, bookkeepingStartDate: administrations.bookkeepingStartDate })
      .from(administrations)
      .where(eq(administrations.id, administrationId));
    if (!current) throw notFound('Administratie');
    const { vatPeriod = current.vatPeriod, vatExemptFrom = current.vatExemptFrom, bookkeepingStartDate = current.bookkeepingStartDate } = next;
    await checkVatExemptFrom(tx, administrationId, { vatPeriod, vatExemptFrom, bookkeepingStartDate });
  }
  return next;
}

export async function updateAdministration(ctx: Ctx, input: z.input<typeof updateAdministrationInput>): Promise<Administration> {
  const data = parseInput(updateAdministrationInput, input);
  const { invoiceFooters, ...plain } = data;
  if (plain.paymentLink !== undefined) plain.paymentLink = checkedPaymentLink(plain.paymentLink);
  const footers = invoiceFooters && JSON.stringify(Object.fromEntries(Object.entries(invoiceFooters).map(([language, text]) => [language, text || null])));
  return mutate(ctx, { action: 'administration.update', entityType: 'administration', input: data }, async (tx) => {
    if (data.vatPeriod || data.vatExemptFrom !== undefined) {
      // No booking until commit: whether something is booked decides whether the choice may change.
      await tx.execute(sql`select app.lock_periods_for_closing()`);
    }
    const values = await applyVatChange(tx, ctx.administrationId, plain);
    const [row] = await tx.update(administrations).set({ ...values, ...(footers ? { invoiceFooters: sql`jsonb_strip_nulls(${administrations.invoiceFooters} || ${footers}::jsonb)` } : {}) }).where(eq(administrations.id, ctx.administrationId)).returning(columns);
    if (!row) throw notFound('Administratie');
    return { result: row, entityId: row.id, summary: { fields: Object.keys(data) } };
  });
}

/** Whether to show the first setup: only to an owner, since a viewer cannot save it, and not while the administration is read-only. */
export async function needsOnboarding(ctx: Ctx): Promise<boolean> {
  return read(ctx, async (tx, rctx) => {
    if (rctx.role !== 'owner' || rctx.readOnlySince) return false;
    const [row] = await tx.select({ onboardedAt: administrations.onboardedAt }).from(administrations).where(eq(administrations.id, ctx.administrationId));
    return row?.onboardedAt === null;
  });
}

export const completeOnboardingInput = updateAdministrationInput
  .omit({ invoiceLanguages: true, invoiceFooters: true, paymentLink: true, vatExemptFrom: true, korNoteOnInvoice: true })
  .extend({
    legalForm: z.enum(SUPPORTED_LEGAL_FORMS),
    /** Required for a vof or maatschap, refused for another legal form. */
    partners: newPartnersInput.optional(),
    /** The administration uses the small businesses scheme (B273): from this day, or from the start of the books with null. Not together with vatPeriod. */
    korFrom: z.iso.date().nullable().optional(),
  })
  .strict();

/**
 * Saves the first setup, once per administration: the legal form with its equity accounts, and the company
 * details. The legal form is fixed after this; the other details change through updateAdministration. With the small
 * businesses scheme the setting for VAT returns follows from the day it applies (B273), and an invoice without VAT says
 * that the exemption applies, until the owner turns that off in the settings (B274).
 */
export async function completeOnboarding(ctx: Ctx, input: z.input<typeof completeOnboardingInput>): Promise<Administration> {
  const { partners, korFrom, ...data } = parseInput(completeOnboardingInput, input);
  if (korFrom !== undefined && data.vatPeriod) {
    throw new ServiceError('validation', 'Kies de kleineondernemersregeling (KOR) of een aangifteperiode, niet allebei.');
  }
  return mutate(ctx, { action: 'administration.onboard', entityType: 'administration', input: { ...data, partners, korFrom } }, async (tx) => {
    // No booking until commit: whether something is booked decides what may still change.
    await tx.execute(sql`select app.lock_periods_for_closing()`);
    const [current] = await tx
      .select({ legalForm: administrations.legalForm, onboardedAt: administrations.onboardedAt, bookkeepingStartDate: administrations.bookkeepingStartDate })
      .from(administrations)
      .where(eq(administrations.id, ctx.administrationId))
      .for('update');
    if (!current) throw notFound('Administratie');
    if (current.onboardedAt) throw new ServiceError('conflict', 'Deze administratie is al ingericht. Wijzig de gegevens bij Instellingen.');
    if (data.legalForm !== current.legalForm && (await hasBookings(tx, ctx.administrationId))) {
      throw new ServiceError('validation', 'In deze administratie is al geboekt, dus de rechtsvorm ligt vast. Voor een andere rechtsvorm maak je een nieuwe administratie.');
    }
    const { bookkeepingStartDate = current.bookkeepingStartDate } = data;
    const kor = korFrom === undefined ? null : { ...vatSettingWithKor(korFrom, bookkeepingStartDate), korNoteOnInvoice: true };
    const values = await applyVatChange(tx, ctx.administrationId, { ...data, ...kor });
    const profile = legalFormProfile(data.legalForm);
    const accounts = await applyLegalForm(tx, ctx.administrationId, profile, legalFormProfile(current.legalForm));
    const ofPartners = await applyPartners(tx, ctx.administrationId, profile.hasPartners, partners);
    const [row] = await tx
      .update(administrations)
      .set({ ...values, onboardedAt: new Date() })
      .where(eq(administrations.id, ctx.administrationId))
      .returning(columns);
    if (!row) throw notFound('Administratie');
    return { result: row, entityId: row.id, summary: { fields: Object.keys(data), ...(korFrom === undefined ? {} : { korFrom }), accountsAdded: [...accounts.added.map((a) => a.code), ...ofPartners], accountsArchived: accounts.archived } };
  });
}

/** The administrations the user is a member of (for choosing one after login). */
export async function listMyAdministrations(userId: string): Promise<{ id: string; name: string }[]> {
  return withUser(userId, (tx) =>
    tx.select({ id: administrations.id, name: administrations.name }).from(administrations).orderBy(administrations.name),
  );
}
