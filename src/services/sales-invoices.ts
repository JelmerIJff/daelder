import { and, asc, desc, eq, getTableColumns, gte, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type CreditedVat,
  type InvoiceLineInput,
  type LateInvoice,
  addDays,
  DRAFT_TO_SPLIT,
  DRAFT_VAT_REASONS,
  buildSalesInvoiceEntry,
  codesApartText,
  creditNoteVatId,
  creditVatIdNotice,
  draftInQuarterText,
  draftVatElsewhere,
  draftsToSplitInQuarter,
  draftsWithVatInQuarter,
  formatInvoiceNumber,
  icpVatIdNotice,
  invoiceSeriesKey,
  invoiceTotals,
  invoiceVatPeriod,
  invoiceVatTiming,
  lateDraftsAdvice,
  lineTotalCents,
  lineWithVatIncluded,
  validateFinalization,
  validateNumberFormat,
  vatTimingText,
  vatWithoutReturn,
} from '@/core/sales-invoice';
import { type InvoiceTextValues, draftNumber, fillInvoiceText, unknownPlaceholders } from '@/core/invoice-text';
import { INVOICE_LANGUAGES, type InvoiceLanguage, invoiceLabels } from '@/core/invoice-language';
import { purchaseLinesWithVatIncluded as linesWithVatIncluded } from '@/core/purchase';
import { directReceiptMessage, directReceiptWindow, findDirectReceipt } from '@/core/purchase-duplicates';
import { MAKE_PDFS_MS } from '@/core/missing-pdfs';
import { printedPaymentLink } from '@/core/payment-link';
import { isSettled } from '@/core/document-credit';
import { formatEuro } from '@/core/money';
import { type VatCodeDef, type VatTotal, saleHasRate, vatCodeMap } from '@/core/vat';
import { quarterOf, quarterRange } from '@/core/vat-closing';
import { termPassedText, vatCalendar } from '@/core/vat-correction';
import { CREDIT_LINES_WITHOUT_VAT, type VatPeriod, belongsInVatReturn, bookedWithoutVatText, creditWithoutVatText, vatPeriodOn } from '@/core/vat-period';
import { archivedProductCodeNotices, defaultSalesCode } from '@/core/vat-code-choice';
import { today } from '@/core/today';
import { insertJournalEntry, nextNumber } from '@/db/journal-store';
import {
  administrations,
  contacts,
  documents,
  journalEntries,
  journalLines,
  ledgerAccounts,
  numberSequences,
  products,
  salesInvoiceLines,
  salesInvoices,
  vatCodes,
} from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type BuyerSnapshot, type InvoiceView, type SellerSnapshot, type VatSnapshot, renderInvoiceHtml } from '@/lib/pdf/invoice-html';
import { renderPdf } from '@/lib/pdf/render';
import { type Ctx, ServiceError, notFound } from './context';
import { closedPeriods, directlyBooked, ibansOf } from './direct-payments';
import { damagedFile, readStoredFile, storeDocument } from './documents';
import { languageForCustomer, requireLanguageOn } from './invoice-languages';
import { invoiceMailSchema, loadInvoiceMails } from './invoice-mail-history';
import { checkedPaymentLink, refuseWrong } from './payment-link';
import { mutate, parseInput, read } from './run';
import { type QuarterRef, correctedQuarterOf, importRefusal, importedDateNotice, placeVat, quarterRef, quarterSchema, recordVatCorrection } from './vat-corrections';
import { checkCodeFits, checkCodeFitsOn, loadClosedVatRanges, loadVatSetting, noVatCode } from './vat-period';

// ===== Schemas =====

export const salesInvoiceLineSchema = z.object({
  id: z.uuid(),
  position: z.number().int(),
  productId: z.uuid().nullable(),
  description: z.string(),
  quantityMilli: z.number().int(),
  unitPriceCents: z.number().int(),
  lineTotalCents: z.number().int(),
  vatCodeId: z.uuid(),
  vatCode: z.string(),
  vatRateBps: z.number().int(),
  revenueAccountId: z.uuid(),
});

export const salesInvoiceSummarySchema = z.object({
  id: z.uuid(),
  kind: z.enum(['invoice', 'credit_note']),
  status: z.enum(['draft', 'final']),
  number: z.string().nullable(),
  /** Of the PDF. */
  language: z.enum(INVOICE_LANGUAGES),
  contactId: z.uuid(),
  contactName: z.string(),
  creditedInvoiceId: z.uuid().nullable(),
  invoiceDate: z.string(),
  deliveryDate: z.string().nullable(),
  dueDate: z.string().nullable(),
  reference: z.string().nullable(),
  /** Document amounts, always positive; a credit note subtracts them. */
  subtotalCents: z.number().int(),
  vatCents: z.number().int(),
  totalCents: z.number().int(),
  /** Final documents: the balance on Debtors for this document (signed; 0 is settled). Negative on a paid invoice: the customer paid too much (B284). */
  openCents: z.number().int().nullable(),
  paid: z.boolean(),
  finalizedAt: z.string().nullable(),
  /** Created by an XAF import (open item at the import's year end): no lines and no PDF. */
  isImported: z.boolean(),
});
export type SalesInvoiceSummary = z.infer<typeof salesInvoiceSummarySchema>;

export const salesInvoiceSchema = salesInvoiceSummarySchema.extend({
  /** Changes with every write; send it back as expectedVersion to refuse a save based on an older version. */
  version: z.string(),
  notes: z.string().nullable(),
  paymentLink: z.string().nullable().describe('Link om online te betalen. Definitief: de link zoals hij op de factuur staat. Concept: de link die op dit concept is geplakt; zonder die link komt de vaste link uit de instellingen op de factuur, als die er is.'),
  vatDate: z.string().nullable().describe('Btw-datum: bepaalt in welk btw-kwartaal de factuur valt. Concept: zoals het nu zou worden, of null als dat nog niet te zeggen is. Null in een administratie zonder btw-aangifte en bij een geïmporteerde factuur.'),
  lateInvoice: z
    .object({
      deliveryDate: z.string(),
      latestInvoiceDate: z.string().describe('Uiterlijke factuurdatum: de 15e van de maand na de levering.'),
      belongsIn: z.object({ year: z.number().int(), quarter: z.number().int() }).describe('Het btw-kwartaal waar de btw hoort.'),
      moved: z.boolean().describe('true: de btw gaat naar dat kwartaal. false: dat kan niet meer. Is correctsQuarter dan gevuld, dan is de factuur een correctie op het kwartaal dat daar staat: dat waar de btw hoort, of dat van de factuurdatum als het eerste geen correctie aanneemt; anders blijft de btw in het kwartaal van de factuurdatum.'),
    })
    .nullable()
    .describe('Alleen bij een factuur die zo laat is dat de btw in een eerder kwartaal hoort dan dat van de factuurdatum; anders null. De uitleg staat in notices.'),
  correctsQuarter: quarterSchema.nullable().describe('Het btw-kwartaal waarvan de aangifte al is afgesloten en waarop de factuur een correctie is. Bij een concept: waarop ze een correctie wordt als ze nu definitief wordt gemaakt. Null als dat niet zo is.'),
  notices: z.array(z.string()).describe('Wat de gebruiker moet weten: over een te late factuur of een correctie op een afgesloten aangifte, en bij een concept ook over een datum in of voor de geïmporteerde periode, waarmee het niet definitief kan worden, over btw-codes die niet samen op een factuur kunnen, over een levering van voor de dag vanaf wanneer er geen btw-aangifte meer is, waarvan de btw in geen aangifte kan, over een creditfactuur zonder btw op een factuur met btw, over een creditfactuur met een ander btw-id dan nu bij de klant staat, over een product waarvan de btw-code is gearchiveerd, en over een btw-id uit een ander EU-land dan dat van de klant. De app toont dezelfde teksten voor het definitief maken. Leeg als er niets is.'),
  creditedInvoiceNumber: z.string().nullable(),
  customerVatId: z.string().nullable().describe('Het btw-id van de klant dat op de factuur staat, of bij een concept: dat erop komt. Op een creditfactuur is dat het btw-id van de factuur die ze crediteert; had die er geen, dan dat van het contact.'),
  /** Draft credit note: the VAT that final credit notes for the same invoice already credited (B73). */
  creditedBefore: z.array(z.object({ vatCode: z.string(), rateBps: z.number().int(), baseCents: z.number().int(), vatCents: z.number().int() })),
  journalEntryId: z.uuid().nullable(),
  pdfDocumentId: z.uuid().nullable(),
  /** Drafts: what looks like a placeholder in the texts but is not one, so it would be printed as typed (B195). */
  unknownPlaceholders: z.array(z.string()),
  lines: z.array(salesInvoiceLineSchema),
  /** What was mailed to the customer about it, newest first. Without the text of the mail. */
  mails: z.array(invoiceMailSchema),
});
export type SalesInvoice = z.infer<typeof salesInvoiceSchema>;

const idempotencyKey = z.string().min(1).max(200).optional();
const optionalText = (max: number) => z.string().trim().max(max).transform((s) => (s === '' ? null : s)).nullable().optional();

export const invoiceLineInput = z
  .object({
    productId: z.uuid().nullable().optional(),
    description: z.string().trim().max(2000).optional(),
    quantityMilli: z.number().int().refine((n) => Number.isSafeInteger(n) && n !== 0 && Math.abs(n) <= 1e12, 'Aantal mag niet 0 zijn').default(1000),
    unitPriceCents: z.number().int().refine((n) => Number.isSafeInteger(n) && Math.abs(n) <= 1e12).optional(),
    vatCodeId: z.uuid().optional(),
    revenueAccountId: z.uuid().optional(),
  })
  .strict();
export type InvoiceLineDraftInput = z.input<typeof invoiceLineInput>;

export const createSalesInvoiceDraftInput = z
  .object({
    contactId: z.uuid(),
    invoiceDate: z.iso.date().optional(),
    deliveryDate: z.iso.date().nullable().optional(),
    reference: optionalText(200),
    notes: optionalText(2000),
    /** Standard: the language of the contact, if that one is on. */
    language: z.enum(INVOICE_LANGUAGES).optional(),
    /** Goes before the fixed link of the settings (B223). */
    paymentLink: optionalText(2000),
    lines: z.array(invoiceLineInput).max(200).default([]),
    idempotencyKey,
  })
  .strict();

export const updateSalesInvoiceDraftInput = z
  .object({
    id: z.uuid(),
    contactId: z.uuid().optional(),
    invoiceDate: z.iso.date().optional(),
    deliveryDate: z.iso.date().nullable().optional(),
    reference: optionalText(200),
    notes: optionalText(2000),
    /** Standard: the language of the contact, if that one is on. */
    language: z.enum(INVOICE_LANGUAGES).optional(),
    /** Goes before the fixed link of the settings; null or empty removes it (B223). */
    paymentLink: optionalText(2000),
    /** Replaces all lines when given. */
    lines: z.array(invoiceLineInput).max(200).optional(),
    expectedVersion: z.string().max(50).optional(),
    idempotencyKey,
  })
  .strict();

// ===== Helpers =====

/** The footer for this language, or the general one. */
export const footerIn = (language: InvoiceLanguage, adm: Pick<typeof administrations.$inferSelect, 'invoiceFooter' | 'invoiceFooters'>): string | null => (language === 'nl' ? null : adm.invoiceFooters[language]) ?? adm.invoiceFooter;

/** What an invoice shows of the seller. A final invoice keeps this, so a later change of the settings does not touch it. */
function sellerOf(adm: typeof administrations.$inferSelect, language: InvoiceLanguage): SellerSnapshot {
  return {
    name: adm.legalName ?? adm.name,
    addressLine1: adm.addressLine1,
    addressLine2: adm.addressLine2,
    postalCode: adm.postalCode,
    city: adm.city,
    countryCode: adm.countryCode,
    kvkNumber: adm.kvkNumber,
    vatId: adm.vatId,
    iban: adm.iban,
    email: adm.email,
    phone: adm.phone,
    invoiceFooter: footerIn(language, adm),
    logoDocumentId: adm.logoDocumentId,
    ...(adm.bic ? { bic: adm.bic } : {}),
    ...(adm.bankName ? { bankName: adm.bankName } : {}),
    ...(adm.paymentQr ? { paymentQr: true as const } : {}),
  };
}

/**
 * What the snapshot says of an invoice without VAT for a return: nothing about VAT is printed (B110), except for the exemption of
 * the small businesses scheme when that setting is on (B274). A credit note says so only when the invoice it credits was without
 * VAT as well: the credit of a supply with VAT has no VAT here (B199), and that supply was not exempt.
 */
const printedWithoutVat = (adm: Pick<typeof administrations.$inferSelect, 'korNoteOnInvoice'>, inv: { kind: string }, credited: { vatSnapshot: unknown } | null | undefined): Pick<VatSnapshot, 'withoutVat' | 'korNote'> => {
  const exempt = inv.kind !== 'credit_note' || (credited?.vatSnapshot as VatSnapshot | null | undefined)?.withoutVat === true;
  return { withoutVat: true, ...(adm.korNoteOnInvoice && exempt ? { korNote: true } : {}) };
};

/** The VAT id that was kept with the invoice that a credit note is for, or null. */
const storedVatId = (credited: { buyerSnapshot: unknown } | null | undefined): string | null => (credited?.buyerSnapshot as BuyerSnapshot | null | undefined)?.vatId ?? null;

/** What an invoice shows of the customer; kept by a final invoice as well. A credit note has the VAT id of the invoice it credits (B301). */
function buyerOf(adm: typeof administrations.$inferSelect, contact: typeof contacts.$inferSelect, credited: { buyerSnapshot: unknown } | null | undefined): BuyerSnapshot {
  return {
    companyName: contact.companyName,
    attention: contact.attention,
    addressLine1: contact.addressLine1,
    addressLine2: contact.addressLine2,
    postalCode: contact.postalCode,
    city: contact.city,
    countryCode: contact.countryCode,
    vatId: creditNoteVatId(storedVatId(credited), contact.vatId),
    kvkNumber: contact.kvkNumber,
    ...(adm.customerNumberOnInvoice && contact.customerNumber ? { customerNumber: contact.customerNumber } : {}),
  };
}

/** What the placeholders in the texts of an invoice stand for (B195). */
function textValues(
  inv: { kind: string; invoiceDate: string; language: InvoiceLanguage },
  number: string,
  contact: { companyName: string; attention: string | null; paymentTermDays: number | null },
  adm: { defaultPaymentTermDays: number },
): InvoiceTextValues {
  return { language: inv.language, invoiceDate: inv.invoiceDate, dueDate: dueDateOf(inv, contact, adm), number, customer: contact.companyName, attention: contact.attention };
}

function dueDateOf(inv: { kind: string; invoiceDate: string }, contact: { paymentTermDays: number | null }, adm: { defaultPaymentTermDays: number }): string {
  return inv.kind === 'credit_note' ? inv.invoiceDate : addDays(inv.invoiceDate, contact.paymentTermDays ?? adm.defaultPaymentTermDays);
}

const fillOrNull = (text: string | null, values: InvoiceTextValues) => (text === null ? null : fillInvoiceText(text, values));

type VatRow = typeof vatCodes.$inferSelect;

function toDef(c: VatRow): VatCodeDef {
  return {
    code: c.code,
    name: c.name,
    direction: c.direction as VatCodeDef['direction'],
    rateBps: c.rateBps,
    mechanism: c.mechanism as VatCodeDef['mechanism'],
    baseRubric: c.baseRubric as VatCodeDef['baseRubric'],
    vatRubric: c.vatRubric as VatCodeDef['vatRubric'],
    deductionRubric: c.deductionRubric as VatCodeDef['deductionRubric'],
    periodBasis: c.periodBasis as VatCodeDef['periodBasis'],
    requiresCustomerVatId: c.requiresCustomerVatId,
    invoiceNote: c.invoiceNote,
  };
}

/** What an invoice prints about each VAT code; kept by a final invoice as well. */
function printedVat(perCode: readonly VatTotal[], codes: ReadonlyMap<string, VatCodeDef>): VatSnapshot['perCode'] {
  return perCode.map((t) => {
    const d = codes.get(t.vatCode)!;
    return { code: d.code, name: d.name, rateBps: d.rateBps, mechanism: d.mechanism, baseCents: t.baseCents, vatCents: t.chargedVatCents, note: d.invoiceNote, hasRate: saleHasRate(d) };
  });
}

async function loadVatCodes(tx: Tx, administrationId: string): Promise<VatRow[]> {
  return tx.select().from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
}

async function loadContact(tx: Tx, administrationId: string, id: string) {
  const [c] = await tx.select().from(contacts).where(and(eq(contacts.administrationId, administrationId), eq(contacts.id, id)));
  if (!c) throw new ServiceError('validation', 'Het contact bestaat niet in deze administratie.');
  return c;
}

type InvoiceDates = { kind: string; invoiceDate: string; deliveryDate: string | null };

/** Whether an invoice with these dates has VAT for a return with these codes (B270): see `invoiceVatPeriod`. */
async function loadVatPeriodOf(tx: Tx, administrationId: string, inv: InvoiceDates, codes: ReadonlyMap<string, VatCodeDef>): Promise<(lines: readonly { vatCode: string }[]) => VatPeriod> {
  const setting = await loadVatSetting(tx, administrationId);
  if (setting.vatPeriod === 'none' || setting.vatExemptFrom === null) return () => setting.vatPeriod;
  const calendar = vatCalendar(await loadClosedVatRanges(tx, administrationId), setting.vatExemptFrom);
  const dated = { ...inv, kind: inv.kind as 'invoice' | 'credit_note' };
  return (lines) => {
    try {
      return invoiceVatPeriod(dated, invoiceVatTiming({ ...dated, lines, codes }, calendar), setting);
    } catch {
      // VAT codes that cannot be on one invoice: making it final refuses that.
      return invoiceVatPeriod(dated, { vatDate: inv.invoiceDate, corrects: null }, setting);
    }
  };
}

/** The VAT codes on the lines that an invoice has now, one for each line. */
async function codesOnLines(tx: Tx, administrationId: string, invoiceId: string): Promise<string[]> {
  const rows = await tx.select({ vatCodeId: salesInvoiceLines.vatCodeId }).from(salesInvoiceLines).where(and(eq(salesInvoiceLines.administrationId, administrationId), eq(salesInvoiceLines.invoiceId, invoiceId)));
  return rows.map((r) => r.vatCodeId);
}

/**
 * Fills in product, VAT code and revenue account defaults and computes the line totals. `kept`: the VAT codes that the
 * lines already have. An archived code is refused on a new line (B298), and stays where it was chosen before (B239); the
 * lines of a credit note have the codes of its invoice (B233).
 */
async function resolveLines(tx: Tx, administrationId: string, contact: typeof contacts.$inferSelect, inv: InvoiceDates, inputs: z.output<typeof invoiceLineInput>[], kept: readonly string[] = []) {
  if (inputs.length === 0) return [];
  const codes = await loadVatCodes(tx, administrationId);
  const { vatPeriod } = await loadVatSetting(tx, administrationId);
  const accounts = await tx.select().from(ledgerAccounts).where(eq(ledgerAccounts.administrationId, administrationId)).orderBy(asc(ledgerAccounts.code));
  const productIds = [...new Set(inputs.flatMap((l) => (l.productId ? [l.productId] : [])))];
  const prods = productIds.length ? await tx.select().from(products).where(and(eq(products.administrationId, administrationId), inArray(products.id, productIds))) : [];
  const productOf = (l: (typeof inputs)[number]) => (l.productId ? prods.find((p) => p.id === l.productId) : undefined);
  const accountOf = (l: (typeof inputs)[number]) => l.revenueAccountId ?? productOf(l)?.revenueAccountId;
  const choosable = codes.map((c) => ({ ...c, archived: c.archivedAt !== null }));
  const periodOf = await loadVatPeriodOf(tx, administrationId, inv, vatCodeMap(codes.map(toDef)));
  const given = inputs.map((l) => ({ vatCode: codes.find((c) => c.id === l.vatCodeId)?.code }));
  /** The code for a line that has none (B297). Without VAT returns that is the one without VAT; the stored defaults do not count. */
  const defaultCodeId = (l: (typeof inputs)[number], i: number) => {
    if (vatPeriod === 'none') return noVatCode(codes, 'sales').id;
    const others = given.flatMap(({ vatCode }, j) => (vatCode && j !== i ? [{ vatCode }] : []));
    const defaults = { product: productOf(l)?.vatCodeId, contact: contact.defaultSalesVatCodeId, account: accounts.find((a) => a.id === accountOf(l))?.defaultVatCodeId };
    const found = defaultSalesCode(choosable, defaults, (c) => periodOf([...others, { vatCode: c.code }]) !== 'none');
    given[i] = { vatCode: found?.code };
    return found?.id;
  };
  const left = [...kept];
  /** Whether the line can have this archived code: it takes the place of a line that had it. */
  const wasThere = (id: string) => {
    const at = left.indexOf(id);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  };
  return inputs.map((l, i) => {
    const product = productOf(l);
    if (l.productId && !product) throw new ServiceError('validation', `Regel ${i + 1}: het product bestaat niet in deze administratie.`);
    const explicitAccount = accountOf(l);
    const vatCodeId = l.vatCodeId ?? defaultCodeId(l, i);
    const code = codes.find((c) => c.id === vatCodeId);
    if (!code) throw new ServiceError('validation', `Regel ${i + 1}: kies een btw-code.`);
    if (code.direction !== 'sales') throw new ServiceError('validation', `Regel ${i + 1}: kies een btw-code voor verkoop.`);
    if (code.archivedAt && inv.kind === 'invoice' && !wasThere(code.id)) throw new ServiceError('validation', `Regel ${i + 1}: btw-code ${code.code} is gearchiveerd. Kies een andere btw-code.`);
    checkCodeFits(vatPeriod, code, `Regel ${i + 1}: `);
    const revenue = accounts.filter((a) => a.type === 'revenue' && !a.archivedAt);
    const revenueAccountId = explicitAccount ?? revenue.find((a) => a.defaultVatCodeId === code.id)?.id ?? revenue[0]?.id;
    const account = accounts.find((a) => a.id === revenueAccountId);
    if (!account) throw new ServiceError('validation', `Regel ${i + 1}: de omzetrekening bestaat niet in deze administratie.`);
    if (account.type !== 'revenue') throw new ServiceError('validation', `Regel ${i + 1}: kies een omzetrekening.`);
    const unitPriceCents = l.unitPriceCents ?? product?.unitPriceCents;
    if (unitPriceCents === undefined) throw new ServiceError('validation', `Regel ${i + 1}: vul een prijs in.`);
    return {
      position: i + 1,
      productId: product?.id ?? null,
      // The same as choosing the product in the app.
      description: l.description ?? (product?.description?.trim() || product?.name) ?? '',
      quantityMilli: l.quantityMilli,
      unitPriceCents,
      lineTotalCents: lineTotalCents(l.quantityMilli, unitPriceCents),
      vatCodeId: code.id,
      vatRateBps: code.rateBps,
      revenueAccountId: account.id,
      vatCode: code,
    };
  });
}

/** The VAT of the final credit notes for this invoice, from their snapshots (B73). */
async function loadCreditedBefore(tx: Tx, administrationId: string, creditedInvoiceId: string | null): Promise<CreditedVat[]> {
  if (!creditedInvoiceId) return [];
  const rows = await tx
    .select({ vatSnapshot: salesInvoices.vatSnapshot })
    .from(salesInvoices)
    .where(and(eq(salesInvoices.administrationId, administrationId), eq(salesInvoices.creditedInvoiceId, creditedInvoiceId), eq(salesInvoices.status, 'final')));
  return rows.flatMap((r) => (r.vatSnapshot as VatSnapshot).perCode.map((c) => ({ vatCode: c.code, rateBps: c.rateBps, baseCents: c.baseCents, vatCents: c.vatCents })));
}

/** The unit of each line, from its product. A credit note takes the unit that is on its invoice: the product can have another one since. */
async function loadUnits(tx: Tx, ctx: Ctx, inv: { creditedInvoiceId: string | null }, lines: { productId: string | null }[]): Promise<(string | null)[]> {
  const ids = lines.flatMap((l) => l.productId ?? []);
  if (ids.length === 0) return lines.map(() => null);
  const units = new Map((await tx.select({ id: products.id, unit: products.unit }).from(products).where(and(eq(products.administrationId, ctx.administrationId), inArray(products.id, ids)))).map((p) => [p.id, p.unit]));
  if (inv.creditedInvoiceId) {
    const invoiced = await tx
      .select({ productId: salesInvoiceLines.productId, vatSnapshot: salesInvoices.vatSnapshot })
      .from(salesInvoiceLines)
      .innerJoin(salesInvoices, and(eq(salesInvoices.administrationId, salesInvoiceLines.administrationId), eq(salesInvoices.id, salesInvoiceLines.invoiceId)))
      .where(and(eq(salesInvoiceLines.administrationId, ctx.administrationId), eq(salesInvoiceLines.invoiceId, inv.creditedInvoiceId)))
      .orderBy(asc(salesInvoiceLines.position));
    invoiced.forEach(({ productId, vatSnapshot }, i) => {
      const stored = (vatSnapshot as VatSnapshot).units;
      if (productId && stored) units.set(productId, stored[i] ?? null);
    });
  }
  return lines.map((l) => (l.productId ? (units.get(l.productId) ?? null) : null));
}

/** The base per VAT code of a final invoice. An imported open item may not have its lines: null. */
function invoicedPerCode(inv: { isImported: boolean; vatSnapshot: unknown }): { vatCode: string; baseCents: number }[] | null {
  const { perCode } = inv.vatSnapshot as VatSnapshot;
  if (inv.isImported && perCode.length === 0) return null;
  return perCode.map((c) => ({ vatCode: c.code, baseCents: c.baseCents }));
}

function totalsOf(lines: { quantityMilli: number; unitPriceCents: number; vatCode: VatRow }[], creditedBefore: readonly CreditedVat[]) {
  const defs = vatCodeMap(lines.map((l) => toDef(l.vatCode)));
  return invoiceTotals(lines.map((l) => ({ quantityMilli: l.quantityMilli, unitPriceCents: l.unitPriceCents, vatCode: l.vatCode.code })), defs, creditedBefore);
}

async function writeLines(tx: Tx, administrationId: string, invoiceId: string, creditedInvoiceId: string | null, lines: Awaited<ReturnType<typeof resolveLines>>) {
  await tx.delete(salesInvoiceLines).where(and(eq(salesInvoiceLines.administrationId, administrationId), eq(salesInvoiceLines.invoiceId, invoiceId)));
  if (lines.length) {
    await tx.insert(salesInvoiceLines).values(lines.map(({ vatCode: _code, ...l }) => ({ ...l, administrationId, invoiceId })));
  }
  const t = lines.length ? totalsOf(lines, await loadCreditedBefore(tx, administrationId, creditedInvoiceId)) : { subtotalCents: 0, vatCents: 0, totalCents: 0 };
  return { subtotalCents: t.subtotalCents, vatCents: t.vatCents, totalCents: t.totalCents };
}

/** Debtors balance per document. */
export async function openAmounts(tx: Tx, administrationId: string, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: journalLines.salesInvoiceId, open: sql<number>`coalesce(sum(${journalLines.amountCents}), 0)::bigint` })
    .from(journalLines)
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, journalLines.administrationId), eq(ledgerAccounts.id, journalLines.ledgerAccountId)))
    .where(and(eq(journalLines.administrationId, administrationId), inArray(journalLines.salesInvoiceId, ids), eq(ledgerAccounts.systemRole, 'debtors')))
    .groupBy(journalLines.salesInvoiceId);
  return new Map(rows.map((r) => [r.id ?? '', Number(r.open)]));
}

const summaryColumns = {
  id: salesInvoices.id,
  kind: salesInvoices.kind,
  status: salesInvoices.status,
  number: salesInvoices.number,
  language: salesInvoices.language,
  contactId: salesInvoices.contactId,
  contactName: contacts.companyName,
  creditedInvoiceId: salesInvoices.creditedInvoiceId,
  invoiceDate: salesInvoices.invoiceDate,
  deliveryDate: salesInvoices.deliveryDate,
  dueDate: salesInvoices.dueDate,
  reference: salesInvoices.reference,
  subtotalCents: salesInvoices.subtotalCents,
  vatCents: salesInvoices.vatCents,
  totalCents: salesInvoices.totalCents,
  finalizedAt: salesInvoices.finalizedAt,
  buyerSnapshot: salesInvoices.buyerSnapshot,
  isImported: salesInvoices.isImported,
};

type SummaryRow = {
  [K in keyof typeof summaryColumns]: unknown;
} & { id: string; status: string; kind: string; finalizedAt: Date | null; buyerSnapshot: unknown; contactName: string };

function toSummary(r: SummaryRow, open: Map<string, number>): SalesInvoiceSummary {
  const final = r.status === 'final';
  const openCents = final ? (open.get(r.id) ?? 0) : null;
  const { buyerSnapshot, finalizedAt, ...rest } = r;
  return salesInvoiceSummarySchema.parse({
    ...rest,
    // A final document shows the customer name as it was on the invoice.
    contactName: final ? ((buyerSnapshot as BuyerSnapshot | null)?.companyName ?? r.contactName) : r.contactName,
    subtotalCents: rest.subtotalCents ?? 0,
    vatCents: rest.vatCents ?? 0,
    totalCents: rest.totalCents ?? 0,
    openCents,
    paid: openCents !== null && r.kind === 'invoice' && isSettled((rest.totalCents as number | null) ?? 0, openCents),
    finalizedAt: finalizedAt ? finalizedAt.toISOString() : null,
  });
}

type VatTimingRow = { kind: string; status: string; invoiceDate: string; deliveryDate: string | null; buyer: { countryCode: string; vatId: string | null }; /** Credit note: the VAT on the invoice it credits; 0 otherwise. */ creditedVatCents: number };

/**
 * The VAT date of an invoice, why it is late (B232), and the closed quarter it corrects (B250). A draft gets what making it final would do now. A final
 * invoice keeps what is booked: whether its quarter was closed since does not matter. The notices are what the app
 * shows before it makes the invoice final; what has to be checked before that (B234) is only said on a draft. A draft
 * with a date in or before an imported period cannot become final, so it says that and nothing about its VAT (B267).
 */
async function vatTimingView(
  tx: Tx,
  ctx: Ctx,
  inv: VatTimingRow,
  lines: { vatCode: string }[],
  booked: { vatDate: string; corrects: QuarterRef | null } | null,
): Promise<Pick<SalesInvoice, 'vatDate' | 'lateInvoice' | 'correctsQuarter' | 'notices'>> {
  const none = { vatDate: null, lateInvoice: null, correctsQuarter: null, notices: [] };
  const final = inv.status === 'final';
  const importedNotice = final ? null : await importedDateNotice(tx, ctx, inv.invoiceDate, 'de factuur');
  const setting = await loadVatSetting(tx, ctx.administrationId);
  if ((final && booked === null) || setting.vatPeriod === 'none') return { ...none, notices: importedNotice ? [importedNotice] : [] };
  const codes = vatCodeMap((await loadVatCodes(tx, ctx.administrationId)).map(toDef));
  const inCorrected = (date: string) => booked?.corrects?.year === quarterOf(date).year && booked.corrects.quarter === quarterOf(date).quarter;
  const calendar = booked
    ? { closedOn: (date: string) => (booked.vatDate === date ? null : ''), correctionOn: (date: string) => (inCorrected(date) ? booked.vatDate : null) }
    : vatCalendar(await loadClosedVatRanges(tx, ctx.administrationId), setting.vatExemptFrom);
  const nextReturn = 'nextReturn' in calendar ? calendar.nextReturn : null;
  const input = { ...inv, kind: inv.kind as 'invoice' | 'credit_note', lines, codes };
  const icpNotice = final ? null : icpVatIdNotice(input);
  if (importedNotice) return { ...none, notices: [importedNotice, icpNotice].filter((n) => n !== null) };
  // Making it final refuses that, so its VAT has no date yet (B300).
  const apart = codesApartText(input);
  if (apart) return { ...none, notices: [apart, icpNotice].filter((n) => n !== null) };
  const timing = invoiceVatTiming(input, calendar);
  // From the day without returns it has no VAT, so there is no VAT date either (B270).
  if (invoiceVatPeriod(input, timing, setting) === 'none') {
    const from = setting.vatExemptFrom!;
    // With a VAT code it cannot become final; until then it is an ordinary draft with a date that takes no VAT.
    const creditsVat = inv.creditedVatCents > 0 && !lines.some((l) => belongsInVatReturn(codes.get(l.vatCode)!));
    return { ...none, notices: creditsVat ? [creditWithoutVatText(from)] : final ? [] : [bookedWithoutVatText(from)] };
  }
  const refusal = final ? null : (vatWithoutReturn(input, timing, setting) ?? (timing.corrects && termPassedText(timing.corrects, today())));
  if (refusal) return { ...none, notices: [refusal, icpNotice].filter((n) => n !== null) };
  const returnFollows = vatPeriodOn(setting, timing.vatDate) === 'quarter';
  // A credit note made from the day without returns has lines without VAT, and keeps them when it gets an earlier date.
  const linesWithoutVat = !final && setting.vatExemptFrom !== null && inv.creditedVatCents > 0 && !lines.some((l) => belongsInVatReturn(codes.get(l.vatCode)!));
  return {
    vatDate: booked?.vatDate ?? timing.vatDate,
    lateInvoice: timing.late && lateFacts(timing.late),
    correctsQuarter: booked ? booked.corrects : timing.corrects,
    notices: [vatTimingText(timing, final ? 'final' : 'draft', { returnFollows, nextReturn }), linesWithoutVat ? CREDIT_LINES_WITHOUT_VAT : null, icpNotice].filter((n) => n !== null),
  };
}

const lateFacts = (l: LateInvoice) => ({ deliveryDate: l.deliveryDate, latestInvoiceDate: l.latestInvoiceDate, belongsIn: l.belongsIn, moved: l.closedReason === null });

const namedDraft = {
  id: z.uuid(),
  contactName: z.string(),
  invoiceDate: z.string(),
  deliveryDate: z.string(),
  totalCents: z.number().int(),
};
const shownCount = z.number().int().describe('Hoeveel het er zijn; items bevat hooguit de eerste 20.');

/** Drafts dated outside a quarter whose VAT belongs in it, and drafts to split of which a part can (B240, B300): a warning before closing, not a blocker. */
export const lateDraftSalesInvoicesSchema = z.object({
  count: shownCount,
  items: z.array(
    z.object({
      ...namedDraft,
      latestInvoiceDate: z.string().describe('De laatste dag waarop de factuur op tijd verstuurd kon worden: de 15e van de maand na de levering.'),
      vatDate: z.string().describe('De btw-datum als het concept nu definitief wordt. Die valt in dit kwartaal.'),
      reason: z.enum(DRAFT_VAT_REASONS).describe('late: de factuur is te laat, dus de btw hoort in het kwartaal waarin ze uiterlijk verstuurd had moeten zijn. delivery_date: de btw-code volgt de leverdatum; de factuurdatum kan dan ook voor dit kwartaal liggen.'),
      message: z.string().describe('Het concept en waarom de btw in dit kwartaal hoort.'),
    }),
  ),
  advice: z.string().nullable().describe('Wat de gebruiker moet doen voor het afsluiten, en wat er anders gebeurt. Null als er geen zijn.'),
  toSplit: z
    .object({ count: shownCount, items: z.array(z.object({ ...namedDraft, message: z.string().describe('Het concept en wat de gebruiker ermee doet.') })) })
    .describe('Conceptfacturen met een factuurdatum of leverdatum in dit kwartaal en btw-codes die niet samen op een factuur kunnen. Ze tellen niet mee in count.'),
});
export type LateDraftSalesInvoices = z.infer<typeof lateDraftSalesInvoicesSchema>;

const LATE_DRAFTS_SHOWN = 20;

/** The draft invoices with a delivery date that have a date from `from` on, and what decides where their VAT goes. */
async function loadDraftsWithDelivery(tx: Tx, ctx: Ctx, from: string) {
  const rows = await tx
    .select({
      id: salesInvoices.id,
      kind: salesInvoices.kind,
      contactName: contacts.companyName,
      invoiceDate: salesInvoices.invoiceDate,
      deliveryDate: salesInvoices.deliveryDate,
      totalCents: salesInvoices.totalCents,
      vatCodes: sql<string[]>`array_agg(distinct ${vatCodes.code}::text)`,
    })
    .from(salesInvoices)
    .innerJoin(contacts, and(eq(contacts.administrationId, salesInvoices.administrationId), eq(contacts.id, salesInvoices.contactId)))
    .innerJoin(salesInvoiceLines, and(eq(salesInvoiceLines.administrationId, salesInvoices.administrationId), eq(salesInvoiceLines.invoiceId, salesInvoices.id)))
    .innerJoin(vatCodes, and(eq(vatCodes.administrationId, salesInvoiceLines.administrationId), eq(vatCodes.id, salesInvoiceLines.vatCodeId)))
    .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.status, 'draft'), eq(salesInvoices.kind, 'invoice'), isNotNull(salesInvoices.deliveryDate), gte(sql`greatest(${salesInvoices.invoiceDate}, ${salesInvoices.deliveryDate})`, from)))
    .groupBy(salesInvoices.id, contacts.companyName)
    .orderBy(asc(salesInvoices.invoiceDate), asc(contacts.companyName), asc(salesInvoices.id));
  if (rows.length === 0) return null;
  const drafts = rows.map(({ vatCodes: used, totalCents, ...r }) => ({ ...r, kind: r.kind as 'invoice', deliveryDate: r.deliveryDate!, totalCents: totalCents ?? 0, lines: used.map((vatCode) => ({ vatCode })) }));
  const closed = await loadClosedVatRanges(tx, ctx.administrationId);
  const setting = await loadVatSetting(tx, ctx.administrationId);
  const administration = {
    codes: vatCodeMap((await loadVatCodes(tx, ctx.administrationId)).map(toDef)),
    vatPeriod: setting.vatPeriod,
    calendar: vatCalendar(closed, setting.vatExemptFrom),
  };
  return { drafts, setting, administration };
}

/** Per quarter from the one that starts on `from`, the drafts dated outside it whose VAT belongs in it, and those to split (B240, B300). A closed quarter has none. */
export async function loadLateDrafts(tx: Tx, ctx: Ctx, from: string): Promise<(quarter: { year: number; quarter: number }) => LateDraftSalesInvoices> {
  const loaded = await loadDraftsWithDelivery(tx, ctx, from);
  return (quarter) => {
    const { start, end } = quarterRange(quarter.year, quarter.quarter);
    if (!loaded || vatPeriodOn(loaded.setting, start) === 'none') return { count: 0, items: [], advice: null, toSplit: { count: 0, items: [] } };
    const { drafts, setting, administration } = loaded;
    const found = draftsWithVatInQuarter(quarter, drafts, administration);
    const toSplit = draftsToSplitInQuarter(quarter, drafts, administration);
    const named = (d: (typeof drafts)[number], text: string) => `${d.contactName}, ${formatEuro(d.totalCents)}: ${text}`;
    return {
      count: found.length,
      items: found.slice(0, LATE_DRAFTS_SHOWN).map(({ kind: _kind, lines: _lines, ...d }, i) => ({ ...d, message: named(found[i]!, draftInQuarterText(d)) })),
      advice: lateDraftsAdvice(found, { returnFollows: vatPeriodOn(setting, addDays(end, 1)) === 'quarter' }),
      toSplit: { count: toSplit.length, items: toSplit.slice(0, LATE_DRAFTS_SHOWN).map(({ kind: _kind, lines: _lines, ...d }, i) => ({ ...d, message: named(toSplit[i]!, DRAFT_TO_SPLIT) })) },
    };
  };
}

/** How many drafts dated in this period, within one quarter, have their VAT in another quarter that a return follows over (B300). */
export async function countDraftsWithVatElsewhere(tx: Tx, ctx: Ctx, { start, end }: { start: string; end: string }): Promise<number> {
  const loaded = await loadDraftsWithDelivery(tx, ctx, start);
  if (!loaded) return 0;
  const { drafts, setting, administration } = loaded;
  return drafts.filter((d) => {
    const vatDate = start <= d.invoiceDate && d.invoiceDate <= end ? draftVatElsewhere(d, administration) : null;
    return vatDate !== null && vatPeriodOn(setting, vatDate) === 'quarter';
  }).length;
}

/** What a draft says about a product on it whose VAT code is archived (B298). */
async function archivedProductNotices(tx: Tx, ctx: Ctx, lines: { productId: string | null; vatCodeId: string }[]): Promise<string[]> {
  const ids = lines.flatMap((l) => l.productId ?? []);
  if (ids.length === 0 || (await loadVatSetting(tx, ctx.administrationId)).vatPeriod === 'none') return [];
  const used = await tx.select({ id: products.id, name: products.name, vatCodeId: products.vatCodeId }).from(products).where(and(eq(products.administrationId, ctx.administrationId), inArray(products.id, ids)));
  const codes = (await loadVatCodes(tx, ctx.administrationId)).map((c) => ({ id: c.id, code: c.code, archived: c.archivedAt !== null }));
  return archivedProductCodeNotices(lines.map((l) => ({ product: used.find((p) => p.id === l.productId) ?? null, vatCodeId: l.vatCodeId })), codes);
}

async function loadInvoice(tx: Tx, ctx: Ctx, id: string): Promise<SalesInvoice> {
  const [row] = await tx
    .select({ ...summaryColumns, notes: salesInvoices.notes, paymentLink: salesInvoices.paymentLink, version: versionColumn, buyer: { countryCode: contacts.countryCode, vatId: contacts.vatId } })
    .from(salesInvoices)
    .innerJoin(contacts, and(eq(contacts.administrationId, salesInvoices.administrationId), eq(contacts.id, salesInvoices.contactId)))
    .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, id)));
  if (!row) throw notFound('Factuur');
  const lines = await tx
    .select({
      id: salesInvoiceLines.id,
      position: salesInvoiceLines.position,
      productId: salesInvoiceLines.productId,
      description: salesInvoiceLines.description,
      quantityMilli: salesInvoiceLines.quantityMilli,
      unitPriceCents: salesInvoiceLines.unitPriceCents,
      lineTotalCents: salesInvoiceLines.lineTotalCents,
      vatCodeId: salesInvoiceLines.vatCodeId,
      vatCode: vatCodes.code,
      vatRateBps: salesInvoiceLines.vatRateBps,
      revenueAccountId: salesInvoiceLines.revenueAccountId,
    })
    .from(salesInvoiceLines)
    .innerJoin(vatCodes, and(eq(vatCodes.administrationId, salesInvoiceLines.administrationId), eq(vatCodes.id, salesInvoiceLines.vatCodeId)))
    .where(and(eq(salesInvoiceLines.administrationId, ctx.administrationId), eq(salesInvoiceLines.invoiceId, id)))
    .orderBy(asc(salesInvoiceLines.position));
  const [entry] = await tx
    .select({ id: journalEntries.id, vatDate: journalEntries.vatDate })
    .from(journalEntries)
    .where(and(eq(journalEntries.administrationId, ctx.administrationId), eq(journalEntries.salesInvoiceId, id), sql`${journalEntries.reversesEntryId} is null`));
  const [pdf] = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.salesInvoiceId, id), eq(documents.kind, 'sales_pdf')));
  let creditedInvoiceNumber: string | null = null;
  let creditedVatCents = 0;
  let customerVatId = row.status === 'final' ? storedVatId(row) : row.buyer.vatId;
  let otherVatId: string | null = null;
  if (row.creditedInvoiceId) {
    const [orig] = await tx.select({ number: salesInvoices.number, vatCents: salesInvoices.vatCents, buyerSnapshot: salesInvoices.buyerSnapshot }).from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, row.creditedInvoiceId)));
    creditedInvoiceNumber = orig?.number ?? null;
    creditedVatCents = orig?.vatCents ?? 0;
    if (row.status === 'draft') {
      customerVatId = creditNoteVatId(storedVatId(orig), row.buyer.vatId);
      otherVatId = creditVatIdNotice({ vatId: customerVatId, contactVatId: row.buyer.vatId, invoiceNumber: creditedInvoiceNumber ?? '', customer: row.contactName });
    }
  }
  const open = await openAmounts(tx, ctx.administrationId, [id]);
  const { notes, paymentLink, version, ...summary } = row;
  const timing = await vatTimingView(tx, ctx, { ...row, creditedVatCents }, lines, entry ? { vatDate: entry.vatDate, corrects: await correctedQuarterOf(tx, ctx.administrationId, entry.id) } : null);
  const archivedCodes = row.status === 'draft' && row.kind === 'invoice' ? await archivedProductNotices(tx, ctx, lines) : [];
  return salesInvoiceSchema.parse({
    ...toSummary(summary as SummaryRow, open),
    notes,
    paymentLink,
    version,
    ...timing,
    notices: [...timing.notices, ...(otherVatId ? [otherVatId] : []), ...archivedCodes],
    creditedInvoiceNumber,
    customerVatId,
    creditedBefore: row.status === 'draft' ? await loadCreditedBefore(tx, ctx.administrationId, row.creditedInvoiceId) : [],
    journalEntryId: entry?.id ?? null,
    pdfDocumentId: pdf?.id ?? null,
    unknownPlaceholders: row.status === 'draft' ? unknownPlaceholders([row.reference, notes, ...lines.map((l) => l.description)]) : [],
    lines,
    // The schema leaves out the text.
    mails: row.status === 'final' ? await loadInvoiceMails(tx, ctx, id) : [],
  });
}

/** updated_at in full precision; the trigger on sales_invoices sets it on every write. */
const versionColumn = sql<string>`extract(epoch from ${salesInvoices.updatedAt})::text`;

/** Locks a draft for a change. With `expectedVersion` it refuses when the draft changed since that version was read. */
async function lockDraft(tx: Tx, ctx: Ctx, id: string, expectedVersion?: string) {
  const [row] = await tx
    .select({ ...getTableColumns(salesInvoices), version: versionColumn })
    .from(salesInvoices)
    .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, id)))
    .for('update');
  if (!row) throw notFound('Factuur');
  if (row.status !== 'draft') throw new ServiceError('validation', 'Een definitieve factuur kan niet meer worden gewijzigd. Maak een creditfactuur.');
  if (expectedVersion !== undefined && row.version !== expectedVersion) {
    throw new ServiceError('conflict', 'Dit concept is intussen ergens anders gewijzigd. Je wijzigingen zijn niet opgeslagen. Laad de nieuwste versie en voer ze opnieuw in.');
  }
  return row;
}

// ===== Read =====

export const listSalesInvoicesInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.uuid().optional(),
    status: z.enum(['draft', 'final']).optional(),
    kind: z.enum(['invoice', 'credit_note']).optional(),
    contactId: z.uuid().optional(),
  })
  .strict();

/** Newest first; `cursor` is the id of the last item of the previous page. */
export async function listSalesInvoices(ctx: Ctx, input: z.input<typeof listSalesInvoicesInput> = {}): Promise<{ items: SalesInvoiceSummary[]; nextCursor: string | null }> {
  const q = parseInput(listSalesInvoicesInput, input);
  return read(ctx, async (tx) => {
    const rows = await tx
      .select(summaryColumns)
      .from(salesInvoices)
      .innerJoin(contacts, and(eq(contacts.administrationId, salesInvoices.administrationId), eq(contacts.id, salesInvoices.contactId)))
      .where(
        and(
          eq(salesInvoices.administrationId, ctx.administrationId),
          q.cursor ? lt(salesInvoices.id, q.cursor) : undefined,
          q.status ? eq(salesInvoices.status, q.status) : undefined,
          q.kind ? eq(salesInvoices.kind, q.kind) : undefined,
          q.contactId ? eq(salesInvoices.contactId, q.contactId) : undefined,
        ),
      )
      .orderBy(desc(salesInvoices.id))
      .limit(q.limit + 1);
    const page = rows.slice(0, q.limit);
    const open = await openAmounts(tx, ctx.administrationId, page.filter((r) => r.status === 'final').map((r) => r.id));
    const items = page.map((r) => toSummary(r as SummaryRow, open));
    return { items, nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null };
  });
}

export async function getSalesInvoice(ctx: Ctx, id: string): Promise<SalesInvoice> {
  const iid = parseInput(z.uuid(), id);
  return read(ctx, (tx) => loadInvoice(tx, ctx, iid));
}

// ===== Drafts =====

export async function createSalesInvoiceDraft(ctx: Ctx, input: z.input<typeof createSalesInvoiceDraftInput>): Promise<SalesInvoice> {
  const { idempotencyKey: key, ...data } = parseInput(createSalesInvoiceDraftInput, input);
  return mutate(ctx, { action: 'sales_invoice.create_draft', entityType: 'sales_invoice', input: data, idempotencyKey: key }, async (tx) => {
    const contact = await loadContact(tx, ctx.administrationId, data.contactId);
    if (contact.archivedAt) throw new ServiceError('validation', 'Dit contact is gearchiveerd.');
    await requireLanguageOn(tx, ctx.administrationId, data.language);
    const lines = await resolveLines(tx, ctx.administrationId, contact, { kind: 'invoice', invoiceDate: data.invoiceDate ?? today(), deliveryDate: data.deliveryDate ?? null }, data.lines);
    const [row] = await tx
      .insert(salesInvoices)
      .values({
        administrationId: ctx.administrationId,
        kind: 'invoice',
        contactId: contact.id,
        invoiceDate: data.invoiceDate ?? today(),
        deliveryDate: data.deliveryDate ?? null,
        reference: data.reference ?? null,
        notes: data.notes ?? null,
        paymentLink: checkedPaymentLink(data.paymentLink ?? null),
        language: data.language ?? (await languageForCustomer(tx, ctx.administrationId, contact.language)),
      })
      .returning({ id: salesInvoices.id });
    if (!row) throw new Error('insert returned nothing');
    const totals = await writeLines(tx, ctx.administrationId, row.id, null, lines);
    await tx.update(salesInvoices).set(totals).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, row.id)));
    return { result: await loadInvoice(tx, ctx, row.id), entityId: row.id, summary: { lines: lines.length, totalCents: totals.totalCents } };
  });
}

export async function updateSalesInvoiceDraft(ctx: Ctx, input: z.input<typeof updateSalesInvoiceDraftInput>): Promise<SalesInvoice> {
  const { idempotencyKey: key, id, lines: lineInputs, expectedVersion, ...data } = parseInput(updateSalesInvoiceDraftInput, input);
  return mutate(ctx, { action: 'sales_invoice.update_draft', entityType: 'sales_invoice', input: { id, lines: lineInputs, expectedVersion, ...data }, idempotencyKey: key }, async (tx) => {
    const current = await lockDraft(tx, ctx, id, expectedVersion);
    if (data.contactId && current.kind === 'credit_note' && data.contactId !== current.contactId) {
      throw new ServiceError('validation', 'De klant van een creditfactuur is die van de oorspronkelijke factuur.');
    }
    const contact = await loadContact(tx, ctx.administrationId, data.contactId ?? current.contactId);
    const set: Partial<typeof salesInvoices.$inferInsert> = {};
    if (data.contactId !== undefined) set.contactId = data.contactId;
    if (data.invoiceDate !== undefined) set.invoiceDate = data.invoiceDate;
    if (data.deliveryDate !== undefined) set.deliveryDate = data.deliveryDate;
    if (data.reference !== undefined) set.reference = data.reference;
    if (data.notes !== undefined) set.notes = data.notes;
    if (data.paymentLink !== undefined) {
      if (data.paymentLink && current.kind === 'credit_note') throw new ServiceError('validation', 'Een creditfactuur heeft geen betaallink.');
      set.paymentLink = checkedPaymentLink(data.paymentLink);
    }
    // Another customer brings their own language, unless one is chosen at the same time.
    await requireLanguageOn(tx, ctx.administrationId, data.language, current.language);
    const language = data.language ?? (contact.id === current.contactId ? undefined : await languageForCustomer(tx, ctx.administrationId, contact.language));
    if (language !== undefined) set.language = language;
    if (lineInputs) Object.assign(set, await writeLines(tx, ctx.administrationId, id, current.creditedInvoiceId, await resolveLines(tx, ctx.administrationId, contact, { ...current, ...set }, lineInputs, await codesOnLines(tx, ctx.administrationId, id))));
    if (Object.keys(set).length) await tx.update(salesInvoices).set(set).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, id)));
    return { result: await loadInvoice(tx, ctx, id), entityId: id, summary: { fields: Object.keys(set) } };
  });
}

/** Deletes a draft (UI only; never via MCP). */
export async function deleteSalesInvoiceDraft(ctx: Ctx, input: { id: string }): Promise<{ id: string }> {
  const { id } = parseInput(z.object({ id: z.uuid() }).strict(), input);
  return mutate(ctx, { action: 'sales_invoice.delete_draft', entityType: 'sales_invoice', input: { id } }, async (tx) => {
    await lockDraft(tx, ctx, id);
    await tx.delete(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, id)));
    return { result: { id }, entityId: id };
  });
}

export const createCreditNoteDraftInput = z
  .object({
    invoiceId: z.uuid(),
    invoiceDate: z.iso.date().optional(),
    idempotencyKey,
  })
  .strict();

/**
 * The lines of an invoice for a credit note. From the day without returns a credit note has no VAT and takes the whole
 * amount off the revenue (B199, B270): the lines then get the code without VAT and amounts that include the VAT of the invoice.
 */
async function creditLines(tx: Tx, administrationId: string, note: InvoiceDates, origLines: (typeof salesInvoiceLines.$inferSelect)[]): Promise<z.output<typeof invoiceLineInput>[]> {
  const lines = origLines.map((l) => ({ productId: l.productId, description: l.description, quantityMilli: l.quantityMilli, unitPriceCents: l.unitPriceCents, vatCodeId: l.vatCodeId, revenueAccountId: l.revenueAccountId }));
  const rows = await loadVatCodes(tx, administrationId);
  const codes = vatCodeMap(rows.map(toDef));
  const used = lines.map((l) => rows.find((c) => c.id === l.vatCodeId)!);
  if (!used.some(belongsInVatReturn) || (await loadVatPeriodOf(tx, administrationId, note, codes))(used.map((c) => ({ vatCode: c.code }))) !== 'none') return lines;
  const included = linesWithVatIncluded(origLines.map((l, i) => ({ amountCents: l.lineTotalCents, vatCode: used[i]!.code, vatCents: null })), codes);
  const withoutVat = noVatCode(rows, 'sales').id;
  return lines.map((l, i) => {
    const amount = lineWithVatIncluded(l.quantityMilli, included[i]!);
    // One time an amount is not one unit of the product.
    return { ...l, ...amount, vatCodeId: withoutVat, productId: amount.quantityMilli === l.quantityMilli ? l.productId : null };
  });
}

/** A draft credit note with the lines of a final invoice (B15). Edit the lines for a partial credit. */
export async function createCreditNoteDraft(ctx: Ctx, input: z.input<typeof createCreditNoteDraftInput>): Promise<SalesInvoice> {
  const { idempotencyKey: key, ...data } = parseInput(createCreditNoteDraftInput, input);
  return mutate(ctx, { action: 'sales_invoice.create_credit_note_draft', entityType: 'sales_invoice', input: data, idempotencyKey: key }, async (tx) => {
    const [orig] = await tx.select().from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, data.invoiceId)));
    if (!orig) throw notFound('Factuur');
    if (orig.status !== 'final' || orig.kind !== 'invoice') throw new ServiceError('validation', 'Alleen een definitieve factuur kan worden gecrediteerd.');
    const origLines = await tx.select().from(salesInvoiceLines).where(and(eq(salesInvoiceLines.administrationId, ctx.administrationId), eq(salesInvoiceLines.invoiceId, orig.id))).orderBy(asc(salesInvoiceLines.position));
    const contact = await loadContact(tx, ctx.administrationId, orig.contactId);
    const note = { kind: 'credit_note', invoiceDate: data.invoiceDate ?? today(), deliveryDate: orig.deliveryDate };
    const lines = await resolveLines(tx, ctx.administrationId, contact, note, await creditLines(tx, ctx.administrationId, note, origLines));
    const [row] = await tx
      .insert(salesInvoices)
      .values({
        administrationId: ctx.administrationId,
        kind: 'credit_note',
        contactId: orig.contactId,
        creditedInvoiceId: orig.id,
        invoiceDate: data.invoiceDate ?? today(),
        deliveryDate: orig.deliveryDate,
        reference: orig.reference,
        language: orig.language,
      })
      .returning({ id: salesInvoices.id });
    if (!row) throw new Error('insert returned nothing');
    const totals = await writeLines(tx, ctx.administrationId, row.id, orig.id, lines);
    await tx.update(salesInvoices).set(totals).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, row.id)));
    return { result: await loadInvoice(tx, ctx, row.id), entityId: row.id, summary: { credits: orig.number, totalCents: totals.totalCents } };
  });
}

// ===== Finalize (UI only, never via MCP) =====

export class FinalizationRefused extends ServiceError {}

/** Refused because a receipt of this customer for this amount is already booked as revenue; `confirmDirectReceipt` goes on. */
export class DirectReceiptError extends ServiceError {
  constructor(
    message: string,
    public readonly bankTransactionId: string,
  ) {
    super('conflict', message, { bankTransactionId });
  }
}

/**
 * Gives the draft its number, freezes the seller and buyer data and books the journal entry, all
 * in one transaction. A failure (closed period, missing data) rolls back the number too: no gaps. A receipt that
 * is already booked as revenue would count twice, so that is refused until `confirmDirectReceipt` is given (B123).
 * `confirmedVatDate` is the VAT date the user saw: refused when a quarter was closed or reopened since (B232).
 * When the return of the quarter where its VAT belongs is closed, the invoice is a correction on it, with its own date,
 * and refuses until `vatCorrection` is given (B250). A credit note is never a correction.
 * The caller then has the PDF made with `keepSalesInvoicePdf`, after the commit, so that the invoice is final whatever becomes of it.
 */
export async function finalizeSalesInvoice(ctx: Ctx, input: { id: string; expectedVersion?: string; confirmDirectReceipt?: boolean; confirmedVatDate?: string; vatCorrection?: boolean }): Promise<SalesInvoice> {
  const { id, expectedVersion, confirmDirectReceipt, confirmedVatDate, vatCorrection } = parseInput(z.object({ id: z.uuid(), expectedVersion: z.string().max(50).optional(), confirmDirectReceipt: z.boolean().optional(), confirmedVatDate: z.iso.date().optional(), vatCorrection: z.boolean().optional() }).strict(), input);
  return mutate(ctx, { action: 'sales_invoice.finalize', entityType: 'sales_invoice', input: { id, confirmDirectReceipt: confirmDirectReceipt || undefined, vatCorrection: vatCorrection || undefined } }, async (tx) => {
    // Same lock order as every booking: the shared period guard before any row lock.
    await tx.execute(sql`select pg_advisory_xact_lock_shared(app.period_guard_key(${ctx.administrationId}::uuid))`);
    const inv = await lockDraft(tx, ctx, id, expectedVersion);
    const [adm] = await tx.select().from(administrations).where(eq(administrations.id, ctx.administrationId));
    if (!adm) throw notFound('Administratie');
    const contact = await loadContact(tx, ctx.administrationId, inv.contactId);
    const lineRows = await tx.select().from(salesInvoiceLines).where(and(eq(salesInvoiceLines.administrationId, ctx.administrationId), eq(salesInvoiceLines.invoiceId, id))).orderBy(asc(salesInvoiceLines.position));
    const codeRows = await loadVatCodes(tx, ctx.administrationId);
    const codeById = new Map(codeRows.map((c) => [c.id, c]));
    const defs = vatCodeMap(codeRows.map(toDef));
    const accounts = await tx.select({ id: ledgerAccounts.id, systemRole: ledgerAccounts.systemRole }).from(ledgerAccounts).where(eq(ledgerAccounts.administrationId, ctx.administrationId));
    const debtors = accounts.find((a) => a.systemRole === 'debtors')?.id;
    const vatPayable = accounts.find((a) => a.systemRole === 'vat_payable')?.id;
    if (!debtors || !vatPayable) throw new ServiceError('validation', 'De rekeningen Debiteuren en Te betalen btw ontbreken.');

    // Lines get the current rate of their code; the totals are recomputed.
    const coreLines: InvoiceLineInput[] = lineRows.map((l) => ({
      description: l.description,
      quantityMilli: l.quantityMilli,
      unitPriceCents: l.unitPriceCents,
      vatCode: codeById.get(l.vatCodeId)?.code ?? '?',
      revenueAccountId: l.revenueAccountId,
    }));
    for (const l of lineRows) {
      const rate = codeById.get(l.vatCodeId)?.rateBps;
      if (rate !== undefined && rate !== l.vatRateBps) await tx.update(salesInvoiceLines).set({ vatRateBps: rate }).where(and(eq(salesInvoiceLines.administrationId, ctx.administrationId), eq(salesInvoiceLines.id, l.id)));
    }

    let credited: Parameters<typeof validateFinalization>[0]['credited'] = null;
    let creditedBefore: CreditedVat[] = [];
    let originalOpenCents = 0;
    let creditedRef: VatSnapshot['credited'] = null;
    let creditedInvoice: { vatSnapshot: unknown; buyerSnapshot: unknown } | null = null;
    if (inv.kind === 'credit_note' && inv.creditedInvoiceId) {
      const [orig] = await tx.select().from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, inv.creditedInvoiceId))).for('update');
      if (!orig) throw notFound('Oorspronkelijke factuur');
      const [prev] = await tx
        .select({ sum: sql<number>`coalesce(sum(${salesInvoices.totalCents}), 0)::bigint` })
        .from(salesInvoices)
        .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.creditedInvoiceId, orig.id), eq(salesInvoices.status, 'final')));
      creditedBefore = await loadCreditedBefore(tx, ctx.administrationId, orig.id);
      credited = {
        kind: orig.kind as 'invoice',
        status: orig.status as 'final',
        number: orig.number,
        sameContact: orig.contactId === inv.contactId,
        totalCents: orig.totalCents ?? 0,
        alreadyCreditedCents: Number(prev?.sum ?? 0),
        creditedBefore,
        invoiced: invoicedPerCode(orig),
      };
      originalOpenCents = (await openAmounts(tx, ctx.administrationId, [orig.id])).get(orig.id) ?? 0;
      if (orig.number) creditedRef = { number: orig.number, invoiceDate: orig.invoiceDate };
      creditedInvoice = orig;
    }

    const seller = sellerOf(adm, inv.language);
    const buyer = buyerOf(adm, contact, creditedInvoice);
    // Checked as they will be printed. The number follows only when nothing is wrong.
    const preliminary = textValues(inv, draftNumber(inv.language), contact, adm);
    const vatPeriod = (await loadVatPeriodOf(tx, ctx.administrationId, inv, defs))(coreLines);
    if (vatPeriod !== adm.vatPeriod) for (const l of lineRows) checkCodeFitsOn(adm, adm.vatExemptFrom, codeById.get(l.vatCodeId)!);
    const errors = validateFinalization({
      kind: inv.kind as 'invoice' | 'credit_note',
      invoiceDate: inv.invoiceDate,
      deliveryDate: inv.deliveryDate,
      seller,
      buyer: { ...buyer, name: buyer.companyName },
      lines: coreLines.map((l) => ({ ...l, description: fillInvoiceText(l.description, preliminary) })),
      codes: defs,
      vatPeriod,
      credited,
    });
    if (errors.length > 0) throw new FinalizationRefused('validation', errors.map((e) => e.message).join(' '), errors);
    // Also for a credit note and an invoice without VAT, which `placeVat` does not check (B267).
    const refusal = await importRefusal(tx, ctx, inv.invoiceDate);
    if (refusal) throw refusal;

    const calendar = vatCalendar(await loadClosedVatRanges(tx, ctx.administrationId), adm.vatExemptFrom);
    const timing = invoiceVatTiming(
      { kind: inv.kind as 'invoice' | 'credit_note', invoiceDate: inv.invoiceDate, deliveryDate: inv.deliveryDate, lines: coreLines, codes: defs, vatPeriod },
      calendar,
    );
    const { vatDate, late, corrects } = timing;
    const withoutReturn = vatWithoutReturn({ kind: inv.kind as 'invoice' | 'credit_note', invoiceDate: inv.invoiceDate, deliveryDate: inv.deliveryDate, lines: coreLines, codes: defs }, timing, adm);
    if (withoutReturn) throw new ServiceError('validation', withoutReturn);
    if (confirmedVatDate !== undefined && confirmedVatDate !== vatDate) {
      throw new ServiceError('conflict', 'Er is intussen een btw-kwartaal afgesloten of heropend, dus de btw van deze factuur komt in een ander kwartaal dan je hebt bevestigd. Er is niets definitief gemaakt. Laad de nieuwste versie en maak de factuur dan opnieuw definitief.');
    }

    const totals = invoiceTotals(coreLines, defs, creditedBefore);
    const entryLines = buildSalesInvoiceEntry({ kind: inv.kind as 'invoice' | 'credit_note', lines: coreLines, codes: defs, accounts: { debtors, vatPayable }, originalOpenCents, creditedBefore });
    if (inv.kind === 'credit_note' && vatCorrection) throw new ServiceError('validation', 'Een creditfactuur telt in het kwartaal van haar eigen datum, dus dit is geen correctie. Maak haar definitief zonder die bevestiging.');
    const placement =
      inv.kind === 'credit_note'
        ? { vatDate, corrects: null }
        : await placeVat(tx, ctx, {
            // The quarter where the VAT belongs; `vatDate` is where it goes.
            vatDate: corrects ? quarterRange(corrects.year, corrects.quarter).start : vatDate,
            bookingDate: inv.invoiceDate,
            lines: entryLines,
            vatCorrection,
            inClosedYear: 'Geef de factuur een datum in een open boekjaar.',
          });
    const dueDate = dueDateOf(inv, contact, adm);
    let receiptId: string | null = null;
    if (inv.kind === 'invoice') {
      const { from, to } = directReceiptWindow({ invoiceDate: inv.invoiceDate, dueDate });
      const receipt = findDirectReceipt(
        { invoiceDate: inv.invoiceDate, dueDate, totalCents: totals.totalCents, customerName: contact.companyName, customerIbans: await ibansOf(tx, ctx, contact.id) },
        await directlyBooked(tx, ctx, 'revenue', from, to),
      );
      if (receipt && !confirmDirectReceipt) {
        const periodClosed = (await closedPeriods(tx, ctx)).isFinal(receipt.bookingDate, receipt.hasVat);
        throw new DirectReceiptError(directReceiptMessage(receipt, { periodClosed, withVat: adm.vatPeriod !== 'none', corrects: receipt.hasVat ? corrects : null }), receipt.id);
      }
      receiptId = receipt?.id ?? null;
    }
    const vatSnapshot: VatSnapshot = {
      perCode: printedVat(totals.perCode, defs),
      credited: creditedRef,
      ...(vatPeriod === 'none' ? printedWithoutVat(adm, inv, creditedInvoice) : {}),
      // The PDF is made after this, sometimes much later, and the unit of a product can change before that.
      units: await loadUnits(tx, ctx, inv, lineRows),
    };
    const format = adm.invoiceNumberFormat;
    const value = await nextNumber(tx, ctx.administrationId, 'sales_invoice', invoiceSeriesKey(format, inv.invoiceDate));
    const number = formatInvoiceNumber(format, inv.invoiceDate, value);

    // Filled in for good: the PDF, the screens, the export and MCP all read these texts.
    const texts = textValues(inv, number, contact, adm);
    for (const l of lineRows) {
      const description = fillInvoiceText(l.description, texts);
      if (description !== l.description) await tx.update(salesInvoiceLines).set({ description }).where(and(eq(salesInvoiceLines.administrationId, ctx.administrationId), eq(salesInvoiceLines.id, l.id)));
    }

    await tx
      .update(salesInvoices)
      .set({
        status: 'final',
        number,
        dueDate,
        subtotalCents: totals.subtotalCents,
        vatCents: totals.vatCents,
        totalCents: totals.totalCents,
        reference: fillOrNull(inv.reference, texts),
        notes: fillOrNull(inv.notes, texts),
        paymentLink: refuseWrong(printedPaymentLink({ kind: inv.kind as 'invoice' | 'credit_note', pasted: inv.paymentLink, fixed: adm.paymentLink, totalCents: totals.totalCents, number })),
        sellerSnapshot: { ...seller, invoiceFooter: fillOrNull(seller.invoiceFooter, texts) },
        buyerSnapshot: buyer,
        vatSnapshot,
        finalizedAt: new Date(),
        finalizedByUserId: ctx.userId,
      })
      .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, id)));

    const codeIdByCode = new Map(codeRows.map((c) => [c.code, c.id]));
    const label = inv.kind === 'credit_note' ? 'Creditfactuur' : 'Factuur';
    const entry = await insertJournalEntry(tx, ctx.administrationId, {
      date: inv.invoiceDate,
      vatDate: placement.vatDate,
      description: `${label} ${number} ${contact.companyName}`.slice(0, 500),
      sourceType: 'sales_invoice',
      salesInvoiceId: id,
      createdByUserId: ctx.userId,
      createdVia: ctx.source,
      lines: entryLines.map((l) => ({
        ledgerAccountId: l.accountId,
        amountCents: l.amountCents,
        vatCodeId: l.vatCode ? (codeIdByCode.get(l.vatCode) ?? null) : null,
        vatRubric: l.vatRubric ?? null,
        vatComponent: l.vatComponent ?? null,
        contactId: l.accountId === debtors ? contact.id : null,
        salesInvoiceId: l.openItem === 'self' ? id : l.openItem === 'original' ? inv.creditedInvoiceId : null,
      })),
    });
    await recordVatCorrection(tx, ctx, { entryId: entry.id, placement, lines: entryLines });
    return { result: await loadInvoice(tx, ctx, id), entityId: id, summary: { number, totalCents: totals.totalCents, entryNo: entry.entryNo, vatDate: placement.vatDate, ...(placement.corrects ? { correctsQuarter: quarterRef(placement.corrects) } : {}), ...(late ? { lateInvoice: lateFacts(late) } : {}), ...(receiptId ? { confirmedReceiptBookedDirectly: receiptId } : {}) } };
  });
}

// ===== Numbering settings =====

export const invoiceNumberingSchema = z.object({
  format: z.string(),
  seriesKey: z.string(),
  nextValue: z.number().int(),
  nextNumber: z.string(),
  /** The next value can only be set while no invoice in this series has been finalized here. */
  editable: z.boolean(),
});

/** The numbering for an invoice of this date, inside the caller's transaction. */
export async function loadNumbering(tx: Tx, ctx: Ctx, invoiceDate: string) {
  const [adm] = await tx.select({ format: administrations.invoiceNumberFormat }).from(administrations).where(eq(administrations.id, ctx.administrationId));
  if (!adm) throw notFound('Administratie');
  const seriesKey = invoiceSeriesKey(adm.format, invoiceDate);
  const [seq] = await tx
    .select({ nextValue: numberSequences.nextValue })
    .from(numberSequences)
    .where(and(eq(numberSequences.administrationId, ctx.administrationId), eq(numberSequences.kind, 'sales_invoice'), eq(numberSequences.seriesKey, seriesKey)));
  const [used] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(salesInvoices)
    .where(
      and(
        eq(salesInvoices.administrationId, ctx.administrationId),
        eq(salesInvoices.status, 'final'),
        eq(salesInvoices.isImported, false),
        seriesKey === 'all' ? undefined : sql`extract(year from ${salesInvoices.invoiceDate}) = ${Number(seriesKey)}`,
      ),
    );
  const nextValue = seq?.nextValue ?? 1;
  return { format: adm.format, seriesKey, nextValue, nextNumber: formatInvoiceNumber(adm.format, invoiceDate, nextValue), editable: (used?.n ?? 0) === 0 };
}

export async function getInvoiceNumbering(ctx: Ctx, input: { invoiceDate?: string } = {}): Promise<z.infer<typeof invoiceNumberingSchema>> {
  const q = parseInput(z.object({ invoiceDate: z.iso.date().optional() }).strict(), input);
  return read(ctx, (tx) => loadNumbering(tx, ctx, q.invoiceDate ?? today()));
}

/**
 * Sets the number format and, for the series of `invoiceDate`, the next number (for continuing the
 * numbering of a previous system). The next number can only be set before the first invoice of the
 * series is finalized here, so numbers stay consecutive (B13).
 */
export async function setInvoiceNumbering(ctx: Ctx, input: { format?: string; nextValue?: number; invoiceDate?: string }): Promise<z.infer<typeof invoiceNumberingSchema>> {
  const data = parseInput(z.object({ format: z.string().max(40).optional(), nextValue: z.number().int().min(1).max(99_999_999).optional(), invoiceDate: z.iso.date().optional() }).strict(), input);
  if (data.format !== undefined) {
    const err = validateNumberFormat(data.format);
    if (err) throw new ServiceError('validation', err);
  }
  const date = data.invoiceDate ?? today();
  return mutate(ctx, { action: 'administration.invoice_numbering', entityType: 'administration', input: data }, async (tx) => {
    if (data.format !== undefined) await tx.update(administrations).set({ invoiceNumberFormat: data.format }).where(eq(administrations.id, ctx.administrationId));
    if (data.nextValue !== undefined) {
      const current = await loadNumbering(tx, ctx, date);
      if (!current.editable && data.nextValue !== current.nextValue) {
        throw new ServiceError('validation', 'In deze reeks zijn al facturen definitief gemaakt; het volgende nummer ligt vast.');
      }
      await tx
        .insert(numberSequences)
        .values({ administrationId: ctx.administrationId, kind: 'sales_invoice', seriesKey: current.seriesKey, nextValue: data.nextValue })
        .onConflictDoUpdate({ target: [numberSequences.administrationId, numberSequences.kind, numberSequences.seriesKey], set: { nextValue: data.nextValue } });
    }
    const result = await loadNumbering(tx, ctx, date);
    return { result, entityId: ctx.administrationId, summary: { format: result.format, seriesKey: result.seriesKey, nextValue: result.nextValue } };
  });
}

// ===== PDF =====

async function logoDataUri(ctx: Ctx, tx: Tx, logoDocumentId: string | null): Promise<string | null> {
  if (!logoDocumentId) return null;
  const [doc] = await tx.select({ storageKey: documents.storageKey, sha256: documents.sha256, mime: documents.mimeType }).from(documents).where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.id, logoDocumentId)));
  if (!doc) return null;
  // An invoice without its logo would be another invoice than the user made, so it is not made (B279).
  const bytes = await readStoredFile(doc);
  if (!bytes) throw new ServiceError('not_found', 'Het logo is beschadigd of ontbreekt in de opslag. Upload het opnieuw bij Instellingen, of haal het daar weg.');
  return `data:${doc.mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

/** The view of an invoice: from the snapshot when final, from the current data when draft. */
async function invoiceView(tx: Tx, ctx: Ctx, id: string): Promise<InvoiceView> {
  const [inv] = await tx.select().from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, id)));
  if (!inv) throw notFound('Factuur');
  const lineRows = await tx
    .select({ l: salesInvoiceLines, code: vatCodes })
    .from(salesInvoiceLines)
    .innerJoin(vatCodes, and(eq(vatCodes.administrationId, salesInvoiceLines.administrationId), eq(vatCodes.id, salesInvoiceLines.vatCodeId)))
    .where(and(eq(salesInvoiceLines.administrationId, ctx.administrationId), eq(salesInvoiceLines.invoiceId, id)))
    .orderBy(asc(salesInvoiceLines.position));
  const stored = inv.status === 'final' ? (inv.vatSnapshot as VatSnapshot).units : undefined;
  const units = stored ?? (await loadUnits(tx, ctx, inv, lineRows.map((r) => r.l)));
  const lines = lineRows.map(({ l, code }, i) => ({
    description: l.description,
    quantityMilli: l.quantityMilli,
    unit: units[i] ?? null,
    unitPriceCents: l.unitPriceCents,
    lineTotalCents: l.lineTotalCents,
    vatRateBps: l.vatRateBps,
    vatCode: code.code,
  }));
  let seller: SellerSnapshot;
  let buyer: BuyerSnapshot;
  let vat: VatSnapshot;
  let texts: InvoiceTextValues | null = null;
  let amounts: { subtotalCents: number | null; vatCents: number | null; totalCents: number | null } = inv;
  if (inv.status === 'final') {
    seller = inv.sellerSnapshot as SellerSnapshot;
    buyer = inv.buyerSnapshot as BuyerSnapshot;
    vat = inv.vatSnapshot as VatSnapshot;
  } else {
    const [adm] = await tx.select().from(administrations).where(eq(administrations.id, ctx.administrationId));
    const contact = await loadContact(tx, ctx.administrationId, inv.contactId);
    if (!adm) throw notFound('Administratie');
    texts = textValues(inv, draftNumber(inv.language), contact, adm);
    seller = { ...sellerOf(adm, inv.language), invoiceFooter: fillOrNull(footerIn(inv.language, adm), texts) };
    const codes = vatCodeMap(lineRows.map((r) => toDef(r.code)));
    const totals = invoiceTotals(lines, codes, await loadCreditedBefore(tx, ctx.administrationId, inv.creditedInvoiceId));
    const period = (await loadVatPeriodOf(tx, ctx.administrationId, inv, codes))(lines);
    // The stored totals of a draft are from its last save; another credit note may be final since.
    amounts = totals;
    let credited: VatSnapshot['credited'] = null;
    let creditedInvoice: { vatSnapshot: unknown; buyerSnapshot: unknown } | undefined;
    if (inv.creditedInvoiceId) {
      const [orig] = await tx.select({ number: salesInvoices.number, invoiceDate: salesInvoices.invoiceDate, vatSnapshot: salesInvoices.vatSnapshot, buyerSnapshot: salesInvoices.buyerSnapshot }).from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, inv.creditedInvoiceId)));
      if (orig?.number) credited = { number: orig.number, invoiceDate: orig.invoiceDate };
      creditedInvoice = orig;
    }
    buyer = buyerOf(adm, contact, creditedInvoice);
    vat = {
      perCode: printedVat(totals.perCode, codes),
      credited,
      // With a VAT code it cannot become final (B270); until then it shows what its lines say.
      ...(totals.vatCents === 0 && period === 'none' ? printedWithoutVat(adm, inv, creditedInvoice) : {}),
    };
  }
  return {
    language: inv.language,
    kind: inv.kind as InvoiceView['kind'],
    status: inv.status as InvoiceView['status'],
    number: inv.number,
    invoiceDate: inv.invoiceDate,
    deliveryDate: inv.deliveryDate,
    dueDate: inv.dueDate,
    reference: texts ? fillOrNull(inv.reference, texts) : inv.reference,
    notes: texts ? fillOrNull(inv.notes, texts) : inv.notes,
    paymentLink: inv.status === 'final' ? inv.paymentLink : null,
    seller,
    buyer,
    lines: texts ? lines.map((l) => ({ ...l, description: fillInvoiceText(l.description, texts) })) : lines,
    vat,
    subtotalCents: amounts.subtotalCents ?? 0,
    vatCents: amounts.vatCents ?? 0,
    totalCents: amounts.totalCents ?? 0,
    logoDataUri: await logoDataUri(ctx, tx, seller.logoDocumentId),
  };
}

export function invoicePdfFilename(v: { kind: string; number: string | null; language: InvoiceLanguage }): string {
  const t = invoiceLabels(v.language);
  return `${v.kind === 'credit_note' ? t.creditNoteFilename : t.filename}-${(v.number ?? t.draft).replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`;
}

/**
 * The PDF of an invoice. A final invoice is rendered once from its snapshot and stored as a document;
 * later calls return the stored file, and refuse when that is missing or damaged (B279). A draft is rendered as a preview and not stored. An imported invoice has none (B200).
 */
export async function getSalesInvoicePdf(ctx: Ctx, id: string): Promise<{ filename: string; bytes: Uint8Array; documentId: string | null }> {
  const iid = parseInput(z.uuid(), id);
  const found = await read(ctx, async (tx) => {
    const [inv] = await tx
      .select({ kind: salesInvoices.kind, number: salesInvoices.number, language: salesInvoices.language, isImported: salesInvoices.isImported })
      .from(salesInvoices)
      .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, iid)));
    if (!inv) throw notFound('Factuur');
    if (inv.isImported) throw new ServiceError('validation', 'Deze factuur is gemaakt in je vorige pakket, dus Daelder heeft er geen pdf van. Het origineel staat in dat pakket.');
    const [doc] = await tx
      .select({ id: documents.id, storageKey: documents.storageKey, sha256: documents.sha256 })
      .from(documents)
      .where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.salesInvoiceId, iid), eq(documents.kind, 'sales_pdf')));
    const view = doc ? null : await invoiceView(tx, ctx, iid);
    return { doc, view, inv };
  });
  const filename = invoicePdfFilename(found.inv);
  if (found.doc) {
    const bytes = await readStoredFile(found.doc);
    if (!bytes) throw damagedFile('sales_pdf');
    return { filename, bytes, documentId: found.doc.id };
  }
  const view = found.view!;
  const bytes = await renderPdf(renderInvoiceHtml(view));
  if (view.status === 'draft') return { filename, bytes, documentId: null };
  try {
    const doc = await mutate(ctx, { action: 'sales_invoice.store_pdf', entityType: 'document', input: { id: iid } }, async (tx) => {
      const d = await storeDocument(tx, ctx, { kind: 'sales_pdf', filename, mimeType: 'application/pdf', bytes, salesInvoiceId: iid });
      return { result: d, entityId: d.id, summary: { salesInvoiceId: iid } };
    });
    return { filename, bytes, documentId: doc.id };
  } catch (e) {
    // A concurrent request stored it first: return that one.
    if (e instanceof ServiceError && e.code === 'conflict') return getSalesInvoicePdf(ctx, iid);
    throw e;
  }
}

/**
 * Makes and stores the PDF of a final invoice that has none yet. For after the commit of `finalizeSalesInvoice` and for the
 * export: a failure is logged and returned as false, and the next export tries again.
 */
export async function keepSalesInvoicePdf(ctx: Ctx, id: string): Promise<boolean> {
  try {
    await getSalesInvoicePdf(ctx, id);
    return true;
  } catch (e) {
    console.error(`Pdf of sales invoice ${id}: ${(e as Error).message}`);
    return false;
  }
}

/** The final invoices of which no PDF is stored, oldest first. `isImported`: made in the previous package, so there never is one. */
export async function loadInvoicesWithoutPdf(tx: Tx, ctx: Ctx): Promise<{ id: string; number: string; kind: 'invoice' | 'credit_note'; invoiceDate: string; customer: string; isImported: boolean }[]> {
  const rows = await tx
    .select({ id: salesInvoices.id, number: salesInvoices.number, kind: salesInvoices.kind, invoiceDate: salesInvoices.invoiceDate, buyer: salesInvoices.buyerSnapshot, isImported: salesInvoices.isImported })
    .from(salesInvoices)
    .leftJoin(documents, and(eq(documents.administrationId, salesInvoices.administrationId), eq(documents.salesInvoiceId, salesInvoices.id), eq(documents.kind, 'sales_pdf')))
    .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.status, 'final'), isNull(documents.id)))
    .orderBy(asc(salesInvoices.invoiceDate), asc(salesInvoices.id));
  return rows.map(({ buyer, ...r }) => ({ ...r, number: r.number!, kind: r.kind as 'invoice' | 'credit_note', customer: (buyer as BuyerSnapshot).companyName }));
}

/**
 * Makes the PDFs that are not there yet, one by one and for `MAKE_PDFS_MS` at most, but always one. Returns the ids of
 * the invoices for which that failed.
 */
export async function makeMissingInvoicePdfs(ctx: Ctx): Promise<Set<string>> {
  const failed = new Set<string>();
  const until = performance.now() + MAKE_PDFS_MS;
  for (const inv of await read(ctx, (tx) => loadInvoicesWithoutPdf(tx, ctx))) {
    if (inv.isImported) continue;
    if (!(await keepSalesInvoicePdf(ctx, inv.id))) failed.add(inv.id);
    if (performance.now() >= until) break;
  }
  return failed;
}
