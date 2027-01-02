import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { detectUploadType, UPLOAD_EXTENSIONS } from '@/core/file-type';
import { UnbalancedEntryError } from '@/core/journal';
import { MAX_DOCUMENT_LINE_COUNT, StatedVatError, buildPrivatePaymentEntry, buildPurchaseEntry } from '@/core/postings';
import {
  LINES_WITHOUT_VAT,
  type ParsedExtraction,
  type PurchaseLineDraft,
  type PurchaseWarning,
  type Reading,
  archivedCodeWarnings,
  atRateOf,
  isConvertedVat,
  isImportCode,
  lowRateCodeFor,
  lowRateNote,
  matchSupplier,
  parseExtraction,
  parseReading,
  proposePurchase,
  purchaseTotals,
  purchaseVatDate,
  purchaseVatDay,
  purchaseWarnings,
  rememberedDefaults,
  separateReturnWarning,
  statedVatText,
  toEuroCents,
} from '@/core/purchase';
import { type DirectPayment, directPaymentWarning, directPaymentWindow, duplicateWarning, findDirectPayment, findPurchaseDuplicates } from '@/core/purchase-duplicates';
import { quarterOf } from '@/core/vat-closing';
import { closedServiceDateText, correctedReversalText, movedReversalText, undoneCorrectionText } from '@/core/purchase-reversal';
import { IMPORTED_DATE } from '@/core/split-quarter';
import { isSettled } from '@/core/document-credit';
import { type VatCodeDef, vatCodeMap } from '@/core/vat';
import { vatCalendar } from '@/core/vat-correction';
import { type VatPeriod, type VatSetting, belongsInVatReturn, bookedWithoutVatText, codeWithoutVat, vatClosedOn, vatPeriodOn } from '@/core/vat-period';
import { insertJournalEntry } from '@/db/journal-store';
import { contacts, documents, extractions, journalEntries, journalLines, ledgerAccounts, purchaseDocumentLines, purchaseDocuments, vatCodes } from '@/db/schema/public';
import { BusyError, inTurn } from '@/db/turns';
import { type Tx } from '@/db/types';
import { getExtractor } from '@/lib/extraction';
import { PhotoError, heicToJpeg, prepareForExtraction } from '@/lib/images';
import { signUploadUrl } from '@/lib/upload-url';
import { type PersonInput, advancesAccount, checkAdvanceLines, newPersonNameField, refusePerson, requirePerson } from './advances';
import { type Ctx, ServiceError, notFound } from './context';
import { readDocument, storeDocument } from './documents';
import { type EntryDocumentTarget, entryDocumentTargetInput, requireEntryDocumentTarget } from './entry-documents';
import { getLegalFormProfile, loadProfile, missingAccount } from './legal-form';
import { ownerAccounts, requirePartner } from './partners';
import { type QuarterRef, correctedQuarterOf, expectedCorrection, importedDateNotice, placeReversal, placeVat, quarterRef, quarterSchema, recordVatCorrection, undoneCorrection } from './vat-corrections';
import { checkCodeFits, checkCodeFitsOn, loadClosedVatRanges, loadVatSetting, noVatCode } from './vat-period';
import { reversalOf, reversalSchema, vatOfEntry } from './reversals';
import { mutate, parseInput, read, requirePermission } from './run';
import { MAX_UPLOAD_BYTES, inUploadTurn, limitUploads } from './upload-limit';
import { LOCAL_READERS, READER_VERSION, isLocalType, readLocally } from './purchase-reader';
import { closedPeriods, directlyBooked, ibansOf } from './direct-payments';
import { consume } from '@/lib/rate-limit';

// ===== Schemas =====

export const purchaseWarningSchema = z.object({
  code: z.string(),
  message: z.string(),
  /** Duplicate warnings: the other document. */
  purchaseDocumentId: z.uuid().optional(),
  /** payment_booked_directly: the bank transaction that already booked these costs. */
  bankTransactionId: z.uuid().optional(),
});

export const purchaseLineSchema = z.object({
  id: z.uuid(),
  position: z.number().int(),
  description: z.string(),
  ledgerAccountId: z.uuid(),
  vatCodeId: z.uuid(),
  vatCode: z.string(),
  /** Excl. VAT in euro; null in a foreign currency draft without a rate. */
  amountCents: z.number().int().nullable(),
  /** VAT as stated on the document (euro); null means computed. */
  vatCents: z.number().int().nullable(),
  /** The VAT was converted from the document at the rate of the draft; another rate clears it. */
  vatConverted: z.boolean().describe('Het btw-bedrag is omgerekend van het bedrag op het stuk, met de koers van het concept. Met een andere koers vervalt het en wordt de btw berekend. Altijd false bij een stuk in euro.'),
  foreignAmountCents: z.number().int().nullable(),
  documentLineCount: z.number().int().describe('Voor hoeveel regels van het stuk van de leverancier deze regel staat. Het btw-bedrag mag per regel van het stuk ruim een halve cent afwijken van de berekende btw, en minstens 1 cent.'),
});

export const extractedSupplierSchema = z.object({
  name: z.string().nullable(),
  vatId: z.string().nullable(),
  kvkNumber: z.string().nullable(),
  countryCode: z.string().nullable(),
  iban: z.string().nullable(),
});

export const extractionSummarySchema = z.object({
  id: z.uuid(),
  status: z.enum(['pending', 'succeeded', 'failed']),
  /** The model that answered; without an answer the model that was asked. */
  model: z.string(),
  error: z.string().nullable(),
  /** The supplier as read from the document, to create or check the contact. */
  supplier: extractedSupplierSchema.nullable(),
  documentType: z.string().nullable(),
  supplyType: z.enum(['goods', 'services', 'mixed', 'unknown']).nullable().describe('Of het stuk over goederen of diensten gaat, voor zover dat te lezen was.'),
  totalCents: z.number().int().nullable(),
  currency: z.string().nullable(),
});

export const purchaseDocumentSummarySchema = z.object({
  id: z.uuid(),
  status: z.enum(['draft', 'booked', 'reversed']),
  contactId: z.uuid().nullable(),
  contactName: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
  invoiceDate: z.string().nullable(),
  description: z.string().nullable(),
  currency: z.string(),
  /** Total payable in euro (null while incomplete). */
  totalCents: z.number().int().nullable(),
  /** Booked documents: still owed to the supplier (positive) or to receive (negative); 0 is settled. With the other sign than the total when too much was paid (B284). */
  openCents: z.number().int().nullable(),
  paid: z.boolean(),
  documentId: z.uuid().nullable(),
  extractionStatus: z.enum(['pending', 'succeeded', 'failed']).nullable(),
  createdAt: z.string(),
  /** Created by an XAF import (open item at the import's year end): no lines and no file. */
  isImported: z.boolean(),
});
export type PurchaseDocumentSummary = z.infer<typeof purchaseDocumentSummarySchema>;

export const purchaseDocumentSchema = purchaseDocumentSummarySchema.extend({
  deliveryDate: z.string().nullable(),
  dueDate: z.string().nullable(),
  totalForeignCents: z.number().int().nullable(),
  /** Foreign units per euro times 10^6 (ECB quote). */
  fxRateE6: z.number().int().nullable(),
  subtotalCents: z.number().int().nullable(),
  vatCents: z.number().int().nullable(),
  customerDetailsOnDocument: z.boolean().nullable(),
  /** The JPEG made from a HEIC photo, for display. */
  previewDocumentId: z.uuid().nullable(),
  replacesId: z.uuid().nullable(),
  replacedById: z.uuid().nullable(),
  bookedAt: z.string().nullable(),
  journalEntryId: z.uuid().nullable(),
  correctsQuarter: quarterSchema.nullable().describe('Het btw-kwartaal waarvan de aangifte al is afgesloten en waarop het stuk een correctie is. Bij een concept: waarop het een correctie wordt als het nu wordt geboekt; boeken vraagt daarvoor een bevestiging. Null als dat niet zo is, en bij een concept waarvan nog een datum, bedrag of koers ontbreekt.'),
  privatePaymentEntryIds: z.array(z.uuid()),
  reversal: reversalSchema
    .nullable()
    .describe('Wat tegenboeken nu zou doen. Null als het stuk niet is geboekt of uit een vorig pakket komt.'),
  reversalCorrectsQuarter: quarterSchema.nullable().describe('Bij een tegengeboekt stuk: het btw-kwartaal op de afgesloten aangifte waarvan de tegenboeking een correctie is. Null bij een gewone tegenboeking of zonder tegenboeking.'),
  lines: z.array(purchaseLineSchema),
  vatRateNote: z.string().nullable().describe('Bij een concept met verlegde btw of invoer tegen 21%: dat Daelder met 21% rekent, en welke btw-code er is voor 9%. Anders null.'),
  extraction: extractionSummarySchema.nullable(),
  warnings: z.array(purchaseWarningSchema),
});
export type PurchaseDocument = z.infer<typeof purchaseDocumentSchema>;

const idempotencyKey = z.string().min(1).max(200).optional();
const cents = z.number().int().refine((n) => Number.isSafeInteger(n) && Math.abs(n) <= 1e13, 'Bedrag in centen');
const optionalText = (max: number) => z.string().trim().max(max).transform((s) => (s === '' ? null : s)).nullable().optional();

// ===== Helpers =====

type VatRow = typeof vatCodes.$inferSelect;
type AccountRow = typeof ledgerAccounts.$inferSelect;
type DocRow = typeof purchaseDocuments.$inferSelect;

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

async function loadBooks(tx: Tx, administrationId: string) {
  const codeRows = await tx.select().from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
  const accountRows = await tx.select().from(ledgerAccounts).where(eq(ledgerAccounts.administrationId, administrationId)).orderBy(asc(ledgerAccounts.code));
  const role = (r: string) => accountRows.find((a) => a.systemRole === r)?.id;
  const fallbackExpense = accountRows.find((a) => a.code === '4900' && a.type === 'expense')?.id ?? accountRows.find((a) => a.type === 'expense' && !a.archivedAt)?.id;
  const prepayment = accountRows.find((a) => a.code === '1190' && a.type === 'asset')?.id ?? role('suspense');
  return {
    vatSetting: await loadVatSetting(tx, administrationId),
    codeRows,
    codeById: new Map(codeRows.map((c) => [c.id, c])),
    codeIdByCode: new Map(codeRows.map((c) => [c.code, c.id])),
    defs: vatCodeMap(codeRows.map(toDef)),
    /** The codes that can be chosen. */
    offered: vatCodeMap(codeRows.filter((c) => !c.archivedAt).map(toDef)),
    accountRows,
    accountById: new Map(accountRows.map((a) => [a.id, a])),
    roles: { creditors: role('creditors'), vatPayable: role('vat_payable'), vatReceivable: role('vat_receivable') },
    fallbackExpense,
    prepayment,
  };
}
type Books = Awaited<ReturnType<typeof loadBooks>>;

/** A line that counts as the supplier's category: an expense account or a fixed asset (class 0). */
const isCategoryAccount = (a: AccountRow | undefined) => !!a && !a.systemRole && (a.type === 'expense' || (a.type === 'asset' && a.code.startsWith('0')));

interface LineRow {
  description: string;
  ledgerAccountId: string;
  vatCodeId: string;
  amountCents: number | null;
  vatCents: number | null;
  foreignAmountCents: number | null;
  documentLineCount: number;
}

function coreLines(rows: readonly LineRow[], books: Books): PurchaseLineDraft[] {
  return rows.map((l) => ({
    accountId: l.ledgerAccountId,
    amountCents: l.amountCents ?? 0,
    vatCode: books.codeById.get(l.vatCodeId)?.code ?? '?',
    description: l.description || null,
    ...(l.vatCents !== null ? { vatCents: l.vatCents } : {}),
    documentLineCount: l.documentLineCount,
  }));
}

function totalsOf(rows: readonly LineRow[], books: Books): { subtotalCents: number | null; vatCents: number | null; totalCents: number | null; totalForeignCents: number | null } {
  const foreign = rows.every((l) => l.foreignAmountCents !== null) && rows.length > 0 ? rows.reduce((a, l) => a + (l.foreignAmountCents ?? 0), 0) : null;
  if (rows.length === 0 || rows.some((l) => l.amountCents === null)) return { subtotalCents: null, vatCents: null, totalCents: null, totalForeignCents: foreign };
  try {
    return { ...purchaseTotals(coreLines(rows, books), books.defs), totalForeignCents: foreign };
  } catch (e) {
    if (e instanceof StatedVatError) return { subtotalCents: null, vatCents: null, totalCents: null, totalForeignCents: foreign };
    throw e;
  }
}

async function writeLines(tx: Tx, ctx: Ctx, docId: string, rows: readonly LineRow[], books: Books) {
  await tx.delete(purchaseDocumentLines).where(and(eq(purchaseDocumentLines.administrationId, ctx.administrationId), eq(purchaseDocumentLines.purchaseDocumentId, docId)));
  if (rows.length) {
    await tx.insert(purchaseDocumentLines).values(rows.map((l, i) => ({ ...l, administrationId: ctx.administrationId, purchaseDocumentId: docId, position: i + 1 })));
  }
  const t = totalsOf(rows, books);
  await tx
    .update(purchaseDocuments)
    .set({ subtotalCents: t.subtotalCents, vatCents: t.vatCents, totalCents: t.totalCents, totalForeignCents: t.totalForeignCents })
    .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, docId)));
}

/** Proposal lines as stored rows; amounts in a foreign currency are converted when a rate is known. */
function proposalRows(lines: readonly PurchaseLineDraft[], currency: string, fxRateE6: number | null, books: Books): LineRow[] {
  return lines.map((l) => {
    const vatCodeId = books.codeIdByCode.get(l.vatCode);
    if (!vatCodeId) throw new Error(`VAT code ${l.vatCode} is missing`);
    if (currency === 'EUR') return { description: l.description ?? '', ledgerAccountId: l.accountId, vatCodeId, amountCents: l.amountCents, vatCents: l.vatCents ?? null, foreignAmountCents: null, documentLineCount: 1 };
    return {
      description: l.description ?? '',
      ledgerAccountId: l.accountId,
      vatCodeId,
      foreignAmountCents: l.amountCents,
      amountCents: fxRateE6 ? toEuroCents(l.amountCents, fxRateE6) : null,
      vatCents: l.vatCents !== undefined && fxRateE6 ? toEuroCents(l.vatCents, fxRateE6) : null,
      documentLineCount: 1,
    };
  });
}

function sameLines(a: readonly LineRow[], b: readonly LineRow[]): boolean {
  const key = (rows: readonly LineRow[]) => JSON.stringify(rows.map((l) => [l.description, l.ledgerAccountId, l.vatCodeId, l.amountCents, l.vatCents, l.foreignAmountCents, l.documentLineCount]));
  return key(a) === key(b);
}

function rememberedFor(contact: typeof contacts.$inferSelect | undefined, books: Books) {
  if (!contact?.defaultExpenseAccountId) return null;
  const codeOf = (id: string | null | undefined) => (id ? (books.codeById.get(id)?.code ?? null) : null);
  return {
    accountId: contact.defaultExpenseAccountId,
    vatCode: codeOf(contact.defaultPurchaseVatCodeId),
    accountVatCode: codeOf(books.accountById.get(contact.defaultExpenseAccountId)?.defaultVatCodeId),
  };
}

/**
 * `invoiceDate` is the date of the draft: from the day without returns the VAT goes into the costs (B270). `remembers` is
 * the contact whose category is used, when that is not `contact` itself.
 */
function propose(extraction: ParsedExtraction, contact: typeof contacts.$inferSelect | undefined, books: Books, invoiceDate: string | null, remembers = contact) {
  if (!books.fallbackExpense || !books.prepayment) throw new ServiceError('validation', 'Er is geen kostenrekening of rekening voor vooruitbetalingen in het grootboekschema.');
  return proposePurchase({ extraction, remembered: rememberedFor(remembers, books), contactCountryCode: contact?.countryCode, codes: books.defs, offered: books.offered, accounts: { fallbackExpense: books.fallbackExpense, prepayment: books.prepayment }, vatPeriod: vatPeriodOn(books.vatSetting, invoiceDate) });
}

/** Creditors balance per document, as owed to the supplier (positive). */
export async function openAmounts(tx: Tx, administrationId: string, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: journalLines.purchaseDocumentId, open: sql<number>`coalesce(-sum(${journalLines.amountCents}), 0)::bigint` })
    .from(journalLines)
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, journalLines.administrationId), eq(ledgerAccounts.id, journalLines.ledgerAccountId)))
    .where(and(eq(journalLines.administrationId, administrationId), inArray(journalLines.purchaseDocumentId, ids), eq(ledgerAccounts.systemRole, 'creditors')))
    .groupBy(journalLines.purchaseDocumentId);
  return new Map(rows.map((r) => [r.id ?? '', Number(r.open)]));
}

function parsedResult(result: unknown): ParsedExtraction | null {
  if (result === null || result === undefined) return null;
  const r = parseReading(result);
  return r.ok ? r.value : null;
}

function summaryOf(d: DocRow, contactName: string | null, open: Map<string, number>, extractionStatus: string | null): PurchaseDocumentSummary {
  const openCents = d.status === 'draft' ? null : (open.get(d.id) ?? 0);
  return {
    id: d.id,
    status: d.status as PurchaseDocumentSummary['status'],
    contactId: d.contactId,
    contactName,
    invoiceNumber: d.invoiceNumber,
    invoiceDate: d.invoiceDate,
    description: d.description,
    currency: d.currency,
    totalCents: d.totalCents,
    openCents,
    paid: d.status === 'booked' && openCents !== null && (d.totalCents ?? 0) !== 0 && isSettled(d.totalCents ?? 0, openCents),
    documentId: d.documentId,
    extractionStatus: extractionStatus as PurchaseDocumentSummary['extractionStatus'],
    createdAt: d.createdAt.toISOString(),
    isImported: d.isImported,
  };
}

/** Other documents of the same supplier that may be this document (B71). A booked document is only compared with booked ones. */
async function duplicatesOf(tx: Tx, ctx: Ctx, d: DocRow) {
  if (!d.contactId || d.status === 'reversed') return [];
  const others = await tx
    .select({
      id: purchaseDocuments.id,
      status: purchaseDocuments.status,
      invoiceNumber: purchaseDocuments.invoiceNumber,
      invoiceDate: purchaseDocuments.invoiceDate,
      currency: purchaseDocuments.currency,
      totalCents: purchaseDocuments.totalCents,
      totalForeignCents: purchaseDocuments.totalForeignCents,
    })
    .from(purchaseDocuments)
    .where(
      and(
        eq(purchaseDocuments.administrationId, ctx.administrationId),
        eq(purchaseDocuments.contactId, d.contactId),
        ne(purchaseDocuments.id, d.id),
        inArray(purchaseDocuments.status, d.status === 'draft' ? ['draft', 'booked'] : ['booked']),
      ),
    )
    .orderBy(asc(purchaseDocuments.createdAt));
  const candidate = (x: (typeof others)[number]) => ({ ...x, status: x.status as PurchaseDocumentSummary['status'] });
  return findPurchaseDuplicates(candidate(d), others.map(candidate));
}

/** A payment of this document that is already booked as costs, by a booking rule or directly (B71). */
async function directPaymentOf(tx: Tx, ctx: Ctx, d: Pick<DocRow, 'contactId' | 'invoiceNumber' | 'invoiceDate' | 'dueDate' | 'totalCents' | 'status' | 'extractionId'>, supplierName: string | null, vatPeriod: VatPeriod, hasVat: boolean): Promise<{ payment: DirectPayment; warning: PurchaseWarning } | null> {
  if (!d.invoiceDate) return null;
  const { locks, isClosed, isFinal, takesCorrection } = await closedPeriods(tx, ctx);
  // A document from a closed quarter gets a later date to be booked. Its own date must still find the payment.
  const [ext] = d.extractionId && locks > 0
    ? await tx.select({ status: extractions.status, result: extractions.result }).from(extractions).where(and(eq(extractions.administrationId, ctx.administrationId), eq(extractions.id, d.extractionId)))
    : [];
  const readDate = ext?.status === 'succeeded' ? (parsedResult(ext.result)?.invoiceDate ?? null) : null;
  const closedDate = readDate && readDate < d.invoiceDate && isClosed(readDate) ? readDate : null;
  const { from } = directPaymentWindow(closedDate ?? d.invoiceDate);
  const { to } = directPaymentWindow(d.invoiceDate);
  const payments = await directlyBooked(tx, ctx, 'costs', from, to);
  if (payments.length === 0) return null;
  const payment = findDirectPayment({ ...d, closedDate, supplierName, supplierIbans: await ibansOf(tx, ctx, d.contactId) }, payments);
  if (!payment) return null;
  const booked = d.status === 'booked';
  // As long as the year is open, a booking in a closed VAT quarter can still be reversed: without VAT, or as a
  // correction on a return that was closed here (B28, B254).
  const periodClosed = isFinal(payment.bookingDate, payment.hasVat);
  // The same goes for the document, unless a manual entry on its date must take out VAT.
  const documentPeriodClosed = isFinal(d.invoiceDate, hasVat || (periodClosed && payment.hasVat));
  // The VAT that the manual entry takes out: of the document's quarter, or of the payment's when it comes later. A
  // draft that still has to get a date in an open period corrects nothing.
  const vatDate = !documentPeriodClosed ? d.invoiceDate : booked ? payment.bookingDate : null;
  const corrects = payment.hasVat && vatDate && takesCorrection(vatDate) ? quarterRef(quarterOf(vatDate)) : null;
  return { payment, warning: directPaymentWarning(payment, { booked, periodClosed, documentPeriodClosed, withVat: vatPeriod !== 'none', corrects }) };
}

/** Booking refused because this supplier's invoice number is already booked, or its payment is already booked as costs; `confirmDuplicate` books anyway. */
export class DuplicatePurchaseError extends ServiceError {
  constructor(public readonly duplicates: PurchaseWarning[]) {
    super('conflict', duplicates.map((w) => w.message).join(' '), duplicates);
  }
}

type EntryRow = typeof journalEntries.$inferSelect;

/** The entry that booked a document, whether it has VAT for a return, and its reversal. */
async function bookingOf(tx: Tx, ctx: Ctx, id: string): Promise<{ entry: EntryRow; hasVat: boolean; reversal: EntryRow | null } | null> {
  const entries = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.administrationId, ctx.administrationId), eq(journalEntries.purchaseDocumentId, id), eq(journalEntries.sourceType, 'purchase_document')));
  const entry = entries.find((e) => !e.reversesEntryId);
  if (!entry) return null;
  return { entry, hasVat: (await vatOfEntry(tx, ctx, entry.id)) === 'return', reversal: entries.find((e) => e.reversesEntryId === entry.id) ?? null };
}

/** The first quarter without a return, for the texts about VAT that lands in a later one. */
const nextReturnOf = async (tx: Tx, ctx: Ctx, { vatExemptFrom }: VatSetting) => vatCalendar(await loadClosedVatRanges(tx, ctx.administrationId), vatExemptFrom).nextReturn;

/** The VAT dates of the document that a draft replaces and of its reversal. Null without one, or without VAT. */
async function replacedVatDates(tx: Tx, ctx: Ctx, d: Pick<DocRow, 'replacesId'>): Promise<{ vatDate: string; reversalVatDate: string; correction: { belongs: QuarterRef; corrected: QuarterRef; undone: { reopened: boolean } | null } | null } | null> {
  const booked = d.replacesId ? await bookingOf(tx, ctx, d.replacesId) : null;
  if (!booked?.hasVat || !booked.reversal) return null;
  const corrected = await correctedQuarterOf(tx, ctx.administrationId, booked.reversal.id);
  // The document can itself have been a correction (B254).
  const belongs = (await correctedQuarterOf(tx, ctx.administrationId, booked.entry.id)) ?? quarterRef(quarterOf(booked.entry.vatDate));
  return { vatDate: booked.entry.vatDate, reversalVatDate: booked.reversal.vatDate, correction: corrected && { belongs, corrected, undone: await undoneCorrection(tx, ctx.administrationId, booked.entry.id, booked.reversal.id) } };
}

/** The booking of a document: its totals, journal lines and the VAT date by the ordinary rules. Null while a date, amount, rate or account is missing. */
function buildBooking(d: Pick<DocRow, 'invoiceDate' | 'deliveryDate' | 'currency' | 'fxRateE6'>, rows: readonly LineRow[], books: Books) {
  const { creditors, vatPayable, vatReceivable } = books.roles;
  if (!creditors || !vatPayable || !vatReceivable || !d.invoiceDate || (d.currency !== 'EUR' && !d.fxRateE6)) return null;
  if (rows.length === 0 || rows.some((l) => l.amountCents === null)) return null;
  const lines = coreLines(rows, books);
  const totals = purchaseTotals(lines, books.defs);
  const entryLines = buildPurchaseEntry({ kind: 'invoice', lines, codes: books.defs, accounts: { creditors, vatPayable, vatReceivable } });
  const vatDate = purchaseVatDate({ invoiceDate: d.invoiceDate, deliveryDate: d.deliveryDate, vatCodes: lines.map((l) => l.vatCode), codes: books.defs, creditNote: totals.totalCents < 0 });
  return { invoiceDate: d.invoiceDate, lines, totals, entryLines, vatDate };
}

/** The day on which the VAT of these lines belongs (B166): from the day without returns they have none (B270). */
function vatDayOf(d: Pick<DocRow, 'invoiceDate' | 'deliveryDate'>, rows: readonly LineRow[], books: Books): string | null {
  const vatCodes = rows.map((l) => books.codeById.get(l.vatCodeId)?.code ?? '?');
  return purchaseVatDay({ invoiceDate: d.invoiceDate, deliveryDate: d.deliveryDate, vatCodes, codes: books.defs, creditNote: (totalsOf(rows, books).totalCents ?? 0) < 0 });
}

/** The closed quarter that a draft would correct if it were booked now (B250). A supplier that is still missing changes nothing about that. */
async function draftCorrects(tx: Tx, ctx: Ctx, d: DocRow, rows: readonly LineRow[], books: Books): Promise<QuarterRef | null> {
  let booking: ReturnType<typeof buildBooking>;
  try {
    booking = buildBooking(d, rows, books);
  } catch {
    // The amounts or dates cannot be booked as they are; booking says why.
    return null;
  }
  return booking && expectedCorrection(tx, ctx, { vatDate: booking.vatDate, bookingDate: booking.invoiceDate, lines: booking.entryLines });
}

async function loadView(tx: Tx, ctx: Ctx, id: string): Promise<PurchaseDocument> {
  const [d] = await tx.select().from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id)));
  if (!d) throw notFound('Inkoopstuk');
  const books = await loadBooks(tx, ctx.administrationId);
  const contact = d.contactId ? (await tx.select().from(contacts).where(and(eq(contacts.administrationId, ctx.administrationId), eq(contacts.id, d.contactId))))[0] : undefined;
  const lineRows = await tx
    .select()
    .from(purchaseDocumentLines)
    .where(and(eq(purchaseDocumentLines.administrationId, ctx.administrationId), eq(purchaseDocumentLines.purchaseDocumentId, id)))
    .orderBy(asc(purchaseDocumentLines.position));
  const ext = d.extractionId ? (await tx.select().from(extractions).where(and(eq(extractions.administrationId, ctx.administrationId), eq(extractions.id, d.extractionId))))[0] : undefined;
  const entries = await tx
    .select({ id: journalEntries.id, sourceType: journalEntries.sourceType, reversesEntryId: journalEntries.reversesEntryId })
    .from(journalEntries)
    .where(and(eq(journalEntries.administrationId, ctx.administrationId), eq(journalEntries.purchaseDocumentId, id)))
    .orderBy(asc(journalEntries.entryNo));
  const [replacement] = await tx.select({ id: purchaseDocuments.id }).from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.replacesId, id)));
  const [preview] = d.documentId
    ? await tx.select({ id: documents.id }).from(documents).where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.derivedFromDocumentId, d.documentId))).orderBy(asc(documents.createdAt), asc(documents.id)).limit(1)
    : [];
  const open = await openAmounts(tx, ctx.administrationId, [id]);
  const parsed = ext?.status === 'succeeded' ? parsedResult(ext.result) : null;

  const warnings: PurchaseWarning[] = [];
  const vatPeriod = vatPeriodOn(books.vatSetting, vatDayOf(d, lineRows, books));
  if (d.status === 'draft' && vatPeriod !== books.vatSetting.vatPeriod) warnings.push({ code: 'no_vat_return', message: bookedWithoutVatText(books.vatSetting.vatExemptFrom!) });
  const proposal = parsed && propose(parsed, contact, books, d.invoiceDate);
  const hasVat = (codes: readonly string[]) => codes.some((c) => belongsInVatReturn(books.defs.get(c)!));
  // A draft from the day without returns on that gets an earlier date. Without a reading the app cannot tell whether there is VAT.
  if (d.status === 'draft' && books.vatSetting.vatExemptFrom !== null && d.invoiceDate && vatPeriod === 'quarter' && lineRows.length > 0
    && !hasVat(lineRows.map((l) => books.codeById.get(l.vatCodeId)!.code)) && (!proposal || hasVat(proposal.lines.map((l) => l.vatCode)))) {
    warnings.push({ code: 'lines_without_vat', message: LINES_WITHOUT_VAT });
  }
  if (proposal) {
    const fromProposal = proposal.warnings.filter((w) => ['prepayment_settled', 'foreign_vat', 'unknown_rate', 'vat_not_found'].includes(w.code));
    warnings.push(...fromProposal);
    const hasReverseChargeIn = (rubric: string) => lineRows.some((l) => {
      const code = books.codeById.get(l.vatCodeId);
      return code?.mechanism === 'reverse_charge' && code.baseRubric === rubric;
    });
    // A code in rubric 4a answers it: import with a permit, or a service after all (B286). Not when the proposal itself brought
    // the code for import: nobody has chosen it for this draft yet.
    const importProposed = d.status === 'draft' && proposal.lines.some((l) => isImportCode(books.defs.get(l.vatCode)!)) && lineRows.some((l) => isImportCode(books.defs.get(books.codeById.get(l.vatCodeId)!.code)!));
    if (importProposed || !hasReverseChargeIn('4a')) warnings.push(...proposal.warnings.filter((w) => w.code === 'import_of_goods'));
    // Only while the proposed code is still there: another code answers it, and so does a contact in another country (B275).
    const stillProposed = (rubric: string) => d.status === 'draft' && hasReverseChargeIn(rubric);
    if (stillProposed('4b')) warnings.push(...proposal.warnings.filter((w) => w.code === 'supplier_country_unknown'));
    if (stillProposed('2a')) warnings.push(...proposal.warnings.filter((w) => w.code === 'supplier_country_assumed'));
  }
  if (d.status === 'draft') warnings.push(...archivedCodeWarnings(lineRows.map((l) => books.codeById.get(l.vatCodeId)!.code), books.offered));
  const lines = lineRows.map((l) => ({
    id: l.id,
    position: l.position,
    description: l.description,
    ledgerAccountId: l.ledgerAccountId,
    vatCodeId: l.vatCodeId,
    vatCode: books.codeById.get(l.vatCodeId)?.code ?? '?',
    amountCents: l.amountCents,
    vatCents: l.vatCents,
    vatConverted: d.currency !== 'EUR' && parsed !== null && isConvertedVat(l.vatCents, parsed.vatLines, d.fxRateE6),
    foreignAmountCents: l.foreignAmountCents,
    documentLineCount: l.documentLineCount,
  }));
  if (d.status === 'draft' && lineRows.length > 0 && d.totalCents === null && lineRows.every((l) => l.amountCents !== null)) {
    try {
      purchaseTotals(coreLines(lineRows, books), books.defs);
    } catch (e) {
      if (e instanceof StatedVatError) warnings.push({ code: 'totals_mismatch', message: statedVatText(e, { converted: d.currency !== 'EUR' }) });
    }
  }
  if (parsed && parsed.totalCents !== null && d.currency === 'EUR' && parsed.currency === 'EUR' && d.totalCents !== null) {
    const expected = parsed.documentType === 'credit_note' ? -Math.abs(parsed.amountDueCents ?? parsed.totalCents) : (parsed.amountDueCents ?? parsed.totalCents);
    if (expected !== 0 && expected !== d.totalCents) {
      warnings.push({ code: 'totals_mismatch', message: 'Het totaal van de regels wijkt af van het totaal op het stuk. Controleer de bedragen.' });
    }
  }
  if (d.currency !== 'EUR' && !d.fxRateE6) {
    warnings.push({ code: 'foreign_currency', message: `De bedragen staan in ${d.currency}. Vul de koers in: de ECB-koers of de laatst bekende verkoopkoers op de ${vatPeriod === 'none' ? 'factuurdatum' : 'btw-datum'} (B24).` });
  }
  if (vatPeriod === 'none') {
    const w = separateReturnWarning({ countries: [contact?.countryCode, parsed?.supplier.countryCode], vatTreatment: parsed?.vatTreatment ?? null, supplyType: parsed?.supplyType ?? 'unknown' });
    if (w && d.status !== 'reversed' && !d.isImported) warnings.push(w);
  } else {
    warnings.push(...purchaseWarnings({ totalCents: d.totalCents ?? 0, customerDetailsOnDocument: d.customerDetailsOnDocument }));
  }
  if (d.status === 'draft' || (d.status === 'booked' && (open.get(id) ?? 0) !== 0)) {
    const paid = await directPaymentOf(tx, ctx, d, contact?.companyName ?? parsed?.supplier.name ?? null, vatPeriod, lineRows.length === 0 || lineRows.some((l) => books.codeById.get(l.vatCodeId)?.mechanism !== 'none'));
    if (paid) warnings.push(paid.warning);
  }
  warnings.push(...(await duplicatesOf(tx, ctx, d)).map(duplicateWarning));
  const importedNotice = d.status === 'draft' && d.invoiceDate ? await importedDateNotice(tx, ctx, d.invoiceDate, 'de bon') : null;
  if (importedNotice) warnings.push({ code: IMPORTED_DATE, message: importedNotice });
  const replaced = d.status === 'draft' ? await replacedVatDates(tx, ctx, d) : null;
  const correction = replaced?.correction;
  const reversedCorrection = correction && (correction.undone ? undoneCorrectionText(correction.corrected, correction.undone.reopened) : correctedReversalText(correction.belongs, correction.corrected));
  const moved = replaced && (reversedCorrection ?? movedReversalText(replaced.vatDate, replaced.reversalVatDate, await nextReturnOf(tx, ctx, books.vatSetting)));
  if (moved) warnings.push({ code: 'replaces_filed_document', message: moved });
  const booked = d.status === 'booked' && !d.isImported ? await bookingOf(tx, ctx, id) : null;

  const booking = entries.find((e) => e.sourceType === 'purchase_document' && !e.reversesEntryId);
  const reversedPayments = new Set(entries.filter((e) => e.reversesEntryId).map((e) => e.reversesEntryId));
  return purchaseDocumentSchema.parse({
    ...summaryOf(d, contact?.companyName ?? null, open, ext?.status ?? null),
    deliveryDate: d.deliveryDate,
    dueDate: d.dueDate,
    totalForeignCents: d.totalForeignCents,
    fxRateE6: d.fxRateE6,
    subtotalCents: d.subtotalCents,
    vatCents: d.vatCents,
    customerDetailsOnDocument: d.customerDetailsOnDocument,
    previewDocumentId: preview?.id ?? null,
    replacesId: d.replacesId,
    replacedById: replacement?.id ?? null,
    bookedAt: d.bookedAt?.toISOString() ?? null,
    journalEntryId: booking?.id ?? null,
    correctsQuarter: d.status === 'draft' ? await draftCorrects(tx, ctx, d, lineRows, books) : await correctedQuarterOf(tx, ctx.administrationId, booking?.id ?? null),
    reversal: booked && (await reversalOf(tx, ctx, booked.entry, 'stuk')),
    reversalCorrectsQuarter: await correctedQuarterOf(tx, ctx.administrationId, entries.find((e) => booking && e.reversesEntryId === booking.id)?.id ?? null),
    privatePaymentEntryIds: entries.filter((e) => e.sourceType === 'private_payment' && !e.reversesEntryId && !reversedPayments.has(e.id)).map((e) => e.id),
    lines,
    vatRateNote: d.status === 'draft' && vatPeriod === 'quarter' ? lowRateNote(lines.map((l) => l.vatCode), books.defs, books.offered) : null,
    extraction: ext
      ? {
          id: ext.id,
          status: ext.status,
          model: ext.answeredModel ?? ext.model,
          error: ext.error,
          supplier: parsed?.supplier ?? null,
          documentType: parsed?.documentType ?? null,
          supplyType: parsed?.supplyType ?? null,
          totalCents: parsed ? (parsed.amountDueCents ?? parsed.totalCents) : null,
          currency: parsed?.currency ?? null,
        }
      : null,
    warnings,
  });
}

async function lockDraft(tx: Tx, ctx: Ctx, id: string): Promise<DocRow> {
  const [d] = await tx.select().from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id))).for('update');
  if (!d) throw notFound('Inkoopstuk');
  if (d.status !== 'draft') throw new ServiceError('validation', 'Een geboekt inkoopstuk kan niet meer worden gewijzigd; tegenboeken maakt een nieuw concept.');
  return d;
}

function mapCoreError(e: unknown, currency: string): never {
  if (e instanceof StatedVatError) throw new ServiceError('validation', statedVatText(e, { converted: currency !== 'EUR' }), e.message);
  if (e instanceof UnbalancedEntryError) throw new ServiceError('validation', 'Het inkoopstuk heeft geen bedragen om te boeken.', e.errors);
  throw e;
}

// ===== Read =====

export const listPurchaseDocumentsInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(100),
    cursor: z.uuid().optional(),
    status: z.enum(['draft', 'booked', 'reversed']).optional(),
  })
  .strict();

/** Newest first; `cursor` is the id of the last item of the previous page. */
export async function listPurchaseDocuments(ctx: Ctx, input: z.input<typeof listPurchaseDocumentsInput> = {}): Promise<{ items: PurchaseDocumentSummary[]; nextCursor: string | null }> {
  const q = parseInput(listPurchaseDocumentsInput, input);
  return read(ctx, async (tx) => {
    const rows = await tx
      .select({ d: purchaseDocuments, contactName: contacts.companyName, extractionStatus: extractions.status })
      .from(purchaseDocuments)
      .leftJoin(contacts, and(eq(contacts.administrationId, purchaseDocuments.administrationId), eq(contacts.id, purchaseDocuments.contactId)))
      .leftJoin(extractions, and(eq(extractions.administrationId, purchaseDocuments.administrationId), eq(extractions.id, purchaseDocuments.extractionId)))
      .where(
        and(
          eq(purchaseDocuments.administrationId, ctx.administrationId),
          q.status ? eq(purchaseDocuments.status, q.status) : undefined,
          q.cursor ? lt(purchaseDocuments.id, q.cursor) : undefined,
        ),
      )
      .orderBy(desc(purchaseDocuments.id))
      .limit(q.limit + 1);
    const page = rows.slice(0, q.limit);
    const open = await openAmounts(tx, ctx.administrationId, page.filter((r) => r.d.status !== 'draft').map((r) => r.d.id));
    return {
      items: page.map((r) => summaryOf(r.d, r.contactName, open, r.extractionStatus)),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.d.id ?? null) : null,
    };
  });
}

export async function getPurchaseDocument(ctx: Ctx, id: string): Promise<PurchaseDocument> {
  const pid = parseInput(z.uuid(), id);
  return read(ctx, (tx) => loadView(tx, ctx, pid));
}

// ===== Upload and extraction =====

export const uploadPurchaseDocumentInput = z
  .object({
    filename: z.string().trim().min(1).max(255),
    bytes: z.instanceof(Uint8Array),
    /** Run the extraction right after the upload (default). */
    extract: z.boolean().default(true),
    idempotencyKey,
  })
  .strict();

/**
 * Stores a receipt or purchase invoice (pdf, photo or e-invoice) and creates a draft. The same bytes give the
 * same document and the same draft. A HEIC photo is kept and converted to JPEG. Then the draft is filled with a
 * proposal; nothing is booked. An e-invoice is always read here. A pdf or photo goes to the AI, if one is set up;
 * otherwise the app reads the text in a pdf, and a photo has no extraction: the user fills it in.
 */
export async function uploadPurchaseDocument(ctx: Ctx, input: z.input<typeof uploadPurchaseDocumentInput>): Promise<PurchaseDocument & { duplicate: boolean }> {
  const { idempotencyKey: key, extract, ...data } = parseInput(uploadPurchaseDocumentInput, input);
  if (data.bytes.byteLength > MAX_UPLOAD_BYTES) throw new ServiceError('validation', 'Het bestand is groter dan 20 MB.');
  limitUploads(ctx);
  const out = await inUploadTurn(ctx, () => storePurchaseFile(ctx, data, extract, key));
  // Past the limit the file is kept and waits as 'Wordt uitgelezen', to be read later or filled in by hand.
  if (extract && !out.duplicate && (out.reading || (out.usesAi && !extractionWait(ctx)))) await runExtraction(ctx, out.id, out.reading);
  return { ...(await getPurchaseDocument(ctx, out.id)), duplicate: out.duplicate };
}

/** One at a time for everybody, because of the memory it takes. */
async function convertPhoto(bytes: Uint8Array): Promise<Uint8Array> {
  try {
    return await inTurn('convert-photo', 1, () => heicToJpeg(bytes), 20);
  } catch (e) {
    if (e instanceof PhotoError) throw new ServiceError('validation', e.message);
    if (e instanceof BusyError) throw new ServiceError('rate_limited', e.message);
    throw e;
  }
}

async function storePurchaseFile(ctx: Ctx, data: { filename: string; bytes: Uint8Array }, extract: boolean, key: string | undefined): Promise<{ id: string; duplicate: boolean; reading: Reading | null; usesAi: boolean }> {
  await requirePermission(ctx, 'purchase_document.upload');
  const type = detectUploadType(data.bytes);
  if (!type) throw new ServiceError('validation', 'Upload een pdf, een foto (jpeg, png, webp of heic) of een e-factuur (UBL, xml).');
  const jpeg = type === 'image/heic' ? await convertPhoto(data.bytes) : null;
  const ai = type === 'application/xml' ? null : getExtractor((await getLegalFormProfile(ctx)).words.buyer);
  const local = !ai && isLocalType(type) ? { type, ...(await readLocally(ctx, data.bytes, type)) } : null;
  // What nothing can read has no extraction, so it also has nothing that failed. When it is too busy it waits as 'Wordt uitgelezen'.
  const extractor = ai ?? (local && (local.answer || local.busy) ? { model: LOCAL_READERS[local.type], promptVersion: READER_VERSION } : null);
  const sha256 = createHash('sha256').update(data.bytes).digest('hex');
  const stored = await mutate<{ id: string; duplicate: boolean }>(ctx, { action: 'purchase_document.upload', entityType: 'purchase_document', input: { sha256, filename: data.filename }, idempotencyKey: key }, async (tx) => {
    const base = data.filename.replace(/\.[^.]*$/, '') || 'bon';
    const original = await storeDocument(tx, ctx, { kind: 'purchase', filename: `${base}.${UPLOAD_EXTENSIONS[type]}`, mimeType: type, bytes: data.bytes });
    let extractDocId = original.id;
    if (jpeg) extractDocId = (await storeDocument(tx, ctx, { kind: 'purchase', filename: `${base}.jpg`, mimeType: 'image/jpeg', bytes: jpeg, derivedFromDocumentId: original.id })).id;
    const inside = local?.pdf ? await storeDocument(tx, ctx, { kind: 'purchase', filename: `${base}.pdf`, mimeType: 'application/pdf', bytes: local.pdf, derivedFromDocumentId: original.id }) : null;
    // The pdf from an e-invoice and that e-invoice are the same purchase, whichever came first.
    const [source] = await tx.select({ id: documents.derivedFromDocumentId }).from(documents).where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.id, original.id)));
    const sameFile = [original.id, source?.id, inside?.id].filter((x): x is string => !!x);
    const [existing] = await tx
      .select({ id: purchaseDocuments.id })
      .from(purchaseDocuments)
      .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), inArray(purchaseDocuments.documentId, sameFile), ne(purchaseDocuments.status, 'reversed')));
    if (existing) return { result: { id: existing.id, duplicate: true }, entityId: existing.id, summary: { duplicate: true, documentId: original.id } };
    const [ext] = extractor
      ? await tx
          .insert(extractions)
          .values({ administrationId: ctx.administrationId, documentId: extractDocId, model: extractor.model, promptVersion: extractor.promptVersion })
          .returning({ id: extractions.id })
      : [];
    const [doc] = await tx
      .insert(purchaseDocuments)
      .values({ administrationId: ctx.administrationId, documentId: original.id, extractionId: ext?.id ?? null })
      .returning({ id: purchaseDocuments.id });
    return { result: { id: doc!.id, duplicate: false }, entityId: doc!.id, summary: { documentId: original.id, filename: data.filename } };
  });
  return { ...stored, reading: extract ? (local?.answer ?? null) : null, usesAi: ai !== null };
}

/**
 * Runs the pending extraction of a draft and fills the draft with the proposal (supplier match,
 * fields, lines with the remembered category). A refused answer becomes a failed extraction and
 * leaves the draft empty. Only the extraction and the draft change; no journal entry.
 */
export async function extractPurchaseDocument(ctx: Ctx, input: { id: string }): Promise<PurchaseDocument> {
  const { id } = parseInput(z.object({ id: z.uuid() }).strict(), input);
  await requirePermission(ctx, 'purchase_document.extract');
  const xml = await read(ctx, async (tx) => {
    const [d] = await tx.select({ type: documents.mimeType }).from(purchaseDocuments).innerJoin(documents, and(eq(documents.administrationId, purchaseDocuments.administrationId), eq(documents.id, purchaseDocuments.documentId))).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id)));
    return d?.type === 'application/xml';
  });
  const wait = !xml && getExtractor((await getLegalFormProfile(ctx)).words.buyer) ? extractionWait(ctx) : 0;
  if (wait) throw new ServiceError('rate_limited', `Er zijn te veel bonnen achter elkaar uitgelezen. Probeer het over ${Math.ceil(wait / 60)} minuten opnieuw of vul de gegevens zelf in.`);
  return runExtraction(ctx, id);
}

/** Counts one extraction by an AI. That costs money, so there is a limit per administration. */
function extractionWait(ctx: Ctx): number {
  return consume('extractionHour', ctx.administrationId) || consume('extractionDay', ctx.administrationId);
}

/** Receipts being read at this moment. One process serves the app, so asking twice does not pay twice. */
const extracting = new Map<string, Promise<void>>();

async function runExtraction(ctx: Ctx, id: string, reading: Reading | null = null): Promise<PurchaseDocument> {
  const key = `${ctx.administrationId} ${id}`;
  let busy = extracting.get(key);
  if (!busy) {
    busy = extractOnce(ctx, id, reading).finally(() => extracting.delete(key));
    extracting.set(key, busy);
  }
  await busy;
  return getPurchaseDocument(ctx, id);
}

/** `reading` is what the app already read while it stored the file. */
async function extractOnce(ctx: Ctx, id: string, reading: Reading | null): Promise<void> {
  const pending = await read(ctx, async (tx) => {
    const [d] = await tx.select().from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id)));
    if (!d) throw notFound('Inkoopstuk');
    if (!d.extractionId) return null;
    const [e] = await tx.select().from(extractions).where(and(eq(extractions.administrationId, ctx.administrationId), eq(extractions.id, d.extractionId)));
    return e?.status === 'pending' ? e : null;
  });
  if (!pending) return;

  let outcome: { ok: true; raw: unknown; parsed: ParsedExtraction } | { ok: false; error: string };
  let answeredModel: string | null = null;
  let tokens: { input: number | null; output: number | null } = { input: null, output: null };
  try {
    let raw: unknown = reading;
    let parse = parseReading;
    if (!reading) {
      const file = await readDocument(ctx, pending.documentId);
      const type = file.meta.mimeType;
      const ai = type === 'application/xml' ? null : getExtractor((await getLegalFormProfile(ctx)).words.buyer);
      if (ai) {
        const res = await ai.extract(await prepareForExtraction(file.bytes, type));
        answeredModel = res.model;
        tokens = { input: res.inputTokens, output: res.outputTokens };
        raw = res.raw;
        parse = parseExtraction;
      } else {
        // The file waited for its turn, or for an AI that is no longer set up.
        const local = isLocalType(type) ? await readLocally(ctx, file.bytes, type) : null;
        // Too busy again: it keeps waiting.
        if (local?.busy) return;
        raw = local?.answer ?? null;
        if (raw === null) throw new Error('er staat geen tekst in die Daelder zelf kan lezen');
        answeredModel = isLocalType(type) ? LOCAL_READERS[type] : null;
      }
    }
    const parsed = parse(raw);
    outcome = parsed.ok ? { ok: true, raw, parsed: parsed.value } : { ok: false, error: `Antwoord voldoet niet aan het schema: ${parsed.error}` };
  } catch (e) {
    outcome = { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 1000) };
  }

  await mutate(ctx, { action: 'purchase_document.extract', entityType: 'purchase_document', input: { id, extractionId: pending.id } }, async (tx) => {
    const done = await tx
      .update(extractions)
      .set({
        status: outcome.ok ? 'succeeded' : 'failed',
        result: outcome.ok ? (outcome.raw as object) : null,
        error: outcome.ok ? null : outcome.error,
        answeredModel,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        completedAt: new Date(),
      })
      .where(and(eq(extractions.administrationId, ctx.administrationId), eq(extractions.id, pending.id), eq(extractions.status, 'pending')))
      .returning({ id: extractions.id });
    if (done.length === 0 || !outcome.ok) return { result: null, entityId: id, summary: { status: outcome.ok ? 'succeeded' : 'failed' } };

    const [d] = await tx
      .select()
      .from(purchaseDocuments)
      .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id), eq(purchaseDocuments.extractionId, pending.id)))
      .for('update');
    const [hasLines] = await tx.select({ id: purchaseDocumentLines.id }).from(purchaseDocumentLines).where(and(eq(purchaseDocumentLines.administrationId, ctx.administrationId), eq(purchaseDocumentLines.purchaseDocumentId, id))).limit(1);
    // A draft the user already filled in keeps their input.
    if (!d || d.status !== 'draft' || hasLines) return { result: null, entityId: id, summary: { status: 'succeeded', applied: false } };

    const books = await loadBooks(tx, ctx.administrationId);
    const e = outcome.parsed;
    const candidates = await tx
      .select({ id: contacts.id, companyName: contacts.companyName, vatId: contacts.vatId, kvkNumber: contacts.kvkNumber })
      .from(contacts)
      .where(and(eq(contacts.administrationId, ctx.administrationId), isNull(contacts.archivedAt)));
    const match = matchSupplier(e.supplier, candidates);
    const contact = match ? (await tx.select().from(contacts).where(and(eq(contacts.administrationId, ctx.administrationId), eq(contacts.id, match.contactId))))[0] : undefined;
    const proposal = propose(e, contact, books, e.invoiceDate);
    await tx
      .update(purchaseDocuments)
      .set({
        contactId: contact?.id ?? null,
        invoiceNumber: e.invoiceNumber?.slice(0, 100) ?? null,
        invoiceDate: e.invoiceDate,
        deliveryDate: e.deliveryDate,
        dueDate: e.dueDate,
        description: e.description || null,
        currency: e.currency,
        customerDetailsOnDocument: e.customerDetailsOnDocument,
      })
      .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id)));
    await writeLines(tx, ctx, id, proposalRows(proposal.lines, e.currency, null, books), books);
    return { result: null, entityId: id, summary: { status: 'succeeded', applied: true, matchedOn: match?.matchedOn ?? null } };
  });
}

/**
 * A one-time URL to upload a purchase document (MCP, PLAN.md 8), valid for 15 minutes. With a target the file goes
 * with that manual entry or bank transaction instead (B238), and with no other: the target is in the signature. The
 * same idempotency key gives the same user the same URL; the request is in the audit log.
 */
export async function requestDocumentUpload(ctx: Ctx, input: { idempotencyKey?: string; target?: EntryDocumentTarget } = {}): Promise<{ uploadUrl: string; method: 'POST'; expiresAt: string; instructions: string }> {
  const { idempotencyKey: key, target } = parseInput(z.object({ idempotencyKey, target: entryDocumentTargetInput.optional() }).strict(), input);
  if (target) await requirePermission(ctx, 'entry_document.attach');
  return mutate(ctx, { action: 'purchase_document.request_upload', entityType: 'document', input: { userId: ctx.userId, target }, idempotencyKey: key }, async (tx) => {
    if (target) await requireEntryDocumentTarget(tx, ctx, target);
    const signed = signUploadUrl({ administrationId: ctx.administrationId, userId: ctx.userId, clientId: ctx.clientId, target });
    return {
      result: {
        uploadUrl: signed.url,
        method: 'POST' as const,
        expiresAt: signed.expiresAt,
        instructions: `POST de bytes van de pdf, foto of e-factuur (UBL)${target ? ", of van de xlsx, docx, ods of odt zonder macro's," : ''} als body naar deze URL, met de bestandsnaam in de query-parameter filename. ${target ? `Het bestand komt bij de ${'manualEntryId' in target ? 'memoriaalboeking' : 'banktransactie'} en wordt niet uitgelezen of geboekt. Het antwoord bevat het stuk.` : 'Het antwoord bevat het inkoopstuk.'} De URL werkt voor één bestand.`,
      },
      summary: { expiresAt: signed.expiresAt, ...target },
    };
  });
}

// ===== Draft =====

const lineInput = z
  .object({
    description: z.string().trim().max(2000).default(''),
    ledgerAccountId: z.uuid(),
    /** Required, except in an administration without VAT returns; there the amounts include VAT. */
    vatCodeId: z.uuid().optional(),
    /** Excl. VAT in euro. Required for a euro document; computed from the rate otherwise. */
    amountCents: cents.optional(),
    /** Excl. VAT in the document currency (foreign currency only). */
    foreignAmountCents: cents.optional(),
    /** VAT as stated on the document, in euro; leave out to compute. Only for codes with charged VAT. */
    vatCents: cents.nullable().optional(),
    /** For how many lines of the supplier's document this line stands (B243). */
    documentLineCount: z.number().int().min(1).max(MAX_DOCUMENT_LINE_COUNT).default(1),
  })
  .strict();

export const updatePurchaseDocumentDraftInput = z
  .object({
    id: z.uuid(),
    contactId: z.uuid().nullable().optional(),
    /** Creates the supplier as a contact and links it (instead of contactId). */
    newSupplier: z
      .object({
        companyName: z.string().trim().min(1).max(200),
        vatId: optionalText(20),
        kvkNumber: optionalText(8),
        countryCode: z.string().regex(/^[A-Z]{2}$/).default('NL'),
      })
      .strict()
      .optional(),
    invoiceNumber: optionalText(100),
    invoiceDate: z.iso.date().nullable().optional(),
    deliveryDate: z.iso.date().nullable().optional(),
    dueDate: z.iso.date().nullable().optional(),
    description: optionalText(500),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    fxRateE6: z.number().int().positive().nullable().optional(),
    /** Replaces all lines when given. */
    lines: z.array(lineInput).max(100).optional(),
    idempotencyKey,
  })
  .strict();

export async function updatePurchaseDocumentDraft(ctx: Ctx, input: z.input<typeof updatePurchaseDocumentDraftInput>): Promise<PurchaseDocument> {
  const { idempotencyKey: key, ...data } = parseInput(updatePurchaseDocumentDraftInput, input);
  if (data.newSupplier && data.contactId) throw new ServiceError('validation', 'Kies een bestaand contact of maak een nieuwe leverancier, niet beide.');
  return mutate(ctx, { action: 'purchase_document.update', entityType: 'purchase_document', input: data, idempotencyKey: key }, async (tx) => {
    const d = await lockDraft(tx, ctx, data.id);
    const books = await loadBooks(tx, ctx.administrationId);
    let contactId = data.contactId === undefined ? d.contactId : data.contactId;
    if (data.newSupplier) {
      const [c] = await tx
        .insert(contacts)
        .values({ administrationId: ctx.administrationId, isSupplier: true, isCustomer: false, ...data.newSupplier })
        .returning({ id: contacts.id });
      contactId = c!.id;
    } else if (data.contactId) {
      const [c] = await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.administrationId, ctx.administrationId), eq(contacts.id, data.contactId)));
      if (!c) throw new ServiceError('validation', 'Het contact bestaat niet in deze administratie.');
    }
    const currency = data.currency ?? d.currency;
    const fxRateE6 = currency === 'EUR' ? null : data.fxRateE6 === undefined ? d.fxRateE6 : data.fxRateE6;
    await tx
      .update(purchaseDocuments)
      .set({
        contactId,
        ...(data.invoiceNumber !== undefined ? { invoiceNumber: data.invoiceNumber } : {}),
        ...(data.invoiceDate !== undefined ? { invoiceDate: data.invoiceDate } : {}),
        ...(data.deliveryDate !== undefined ? { deliveryDate: data.deliveryDate } : {}),
        ...(data.dueDate !== undefined ? { dueDate: data.dueDate } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        currency,
        fxRateE6,
      })
      .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, d.id)));

    const invoiceDate = data.invoiceDate === undefined ? d.invoiceDate : data.invoiceDate;
    const vatPeriod = vatPeriodOn(books.vatSetting, invoiceDate);
    const ext = d.extractionId ? (await tx.select().from(extractions).where(and(eq(extractions.administrationId, ctx.administrationId), eq(extractions.id, d.extractionId))))[0] : undefined;
    const parsed = ext?.status === 'succeeded' ? parsedResult(ext.result) : null;
    // VAT converted at the old rate does not fit the new one. What was typed in euro stays.
    const otherRate = currency !== 'EUR' && fxRateE6 !== d.fxRateE6;
    const vatAtRate = (vatCents: number | null) => (otherRate && parsed && isConvertedVat(vatCents, parsed.vatLines, d.fxRateE6) ? null : vatCents);
    let rows: LineRow[] | null = null;
    if (data.lines) {
      rows = data.lines.map((l, i) => {
        const account = books.accountById.get(l.ledgerAccountId);
        if (!account) throw new ServiceError('validation', `Regel ${i + 1}: de rekening bestaat niet in deze administratie.`);
        if (account.systemRole && account.systemRole !== 'suspense') throw new ServiceError('validation', `Regel ${i + 1}: kies een kosten- of activarekening, geen systeemrekening.`);
        if (account.type === 'revenue') throw new ServiceError('validation', `Regel ${i + 1}: kies een kosten- of activarekening, geen omzetrekening.`);
        const code = l.vatCodeId ? books.codeById.get(l.vatCodeId) : vatPeriod === 'none' ? noVatCode(books.codeRows, 'purchase') : null;
        if (code === null) throw new ServiceError('validation', `Regel ${i + 1}: kies een btw-code.`);
        if (!code) throw new ServiceError('validation', `Regel ${i + 1}: de btw-code bestaat niet in deze administratie.`);
        if (code.direction !== 'purchase') throw new ServiceError('validation', `Regel ${i + 1}: kies een btw-code voor inkoop.`);
        checkCodeFits(books.vatSetting.vatPeriod, code, `Regel ${i + 1}: `);
        if (l.vatCents != null && code.mechanism !== 'charged') throw new ServiceError('validation', `Regel ${i + 1}: bij ${code.code} staat geen btw-bedrag op het stuk.`);
        if (currency === 'EUR') {
          if (l.amountCents === undefined) throw new ServiceError('validation', `Regel ${i + 1}: vul het bedrag ${vatPeriod === 'none' ? 'inclusief' : 'exclusief'} btw in.`);
          return { description: l.description, ledgerAccountId: l.ledgerAccountId, vatCodeId: code.id, amountCents: l.amountCents, vatCents: l.vatCents ?? null, foreignAmountCents: null, documentLineCount: l.documentLineCount };
        }
        if (l.foreignAmountCents === undefined) throw new ServiceError('validation', `Regel ${i + 1}: vul het bedrag in ${currency} in.`);
        return {
          description: l.description,
          ledgerAccountId: l.ledgerAccountId,
          vatCodeId: code.id,
          foreignAmountCents: l.foreignAmountCents,
          amountCents: fxRateE6 ? toEuroCents(l.foreignAmountCents, fxRateE6) : (l.amountCents ?? null),
          vatCents: vatAtRate(l.vatCents ?? null),
          documentLineCount: l.documentLineCount,
        };
      });
    } else {
      const current = await tx
        .select()
        .from(purchaseDocumentLines)
        .where(and(eq(purchaseDocumentLines.administrationId, ctx.administrationId), eq(purchaseDocumentLines.purchaseDocumentId, d.id)))
        .orderBy(asc(purchaseDocumentLines.position));
      const contactChanged = contactId !== d.contactId && contactId !== null;
      /** The code to put for another one, by id. */
      let replacedCodes: ReadonlyMap<string, string> | null = null;
      // From the day without returns the proposal is the whole amount without VAT (B270).
      const otherProposal = vatPeriod !== vatPeriodOn(books.vatSetting, d.invoiceDate);
      if ((contactChanged || otherProposal) && parsed) {
        // A newly chosen supplier brings its remembered category and its country (B275), and another date can change whether there
        // is VAT: propose the lines again, unless they were changed by hand.
        const contactOf = async (id: string | null) => (id ? (await tx.select().from(contacts).where(and(eq(contacts.administrationId, ctx.administrationId), eq(contacts.id, id))))[0] : undefined);
        const before = await contactOf(d.contactId);
        const chosen = await contactOf(contactId);
        const remembers = rememberedFor(chosen, books) ? chosen : before;
        const earlier = propose({ ...parsed, currency: d.currency }, before, books, d.invoiceDate);
        // What was proposed before a code was archived is no change by hand either (B298).
        const beforeArchiving = propose({ ...parsed, currency: d.currency }, before, { ...books, offered: books.defs }, d.invoiceDate);
        const now = propose({ ...parsed, currency }, chosen, books, invoiceDate, remembers);
        const again = proposalRows(now.lines, currency, fxRateE6, books);
        if ([earlier, beforeArchiving].some((p) => sameLines(current, proposalRows(p.lines, d.currency, d.fxRateE6, books)))) {
          if (!sameLines(current, again)) rows = again;
        } else if (!otherProposal && earlier.warnings.some((w) => w.code === 'supplier_country_unknown')) {
          // Lines that were changed stay, but the code that assumed another EU country follows the country of the supplier (B275).
          const reverseCharge = (p: typeof now) => p.lines.map((l) => l.vatCode).find((c) => books.defs.get(c)?.mechanism === 'reverse_charge');
          // Goods from outside the EU are an import, without reverse charge unless the supplier is remembered with a permit (B286).
          const imported = now.warnings.some((w) => w.code === 'import_of_goods');
          const assumed = [earlier, beforeArchiving].flatMap((p) => reverseCharge(p) ?? []);
          const known = reverseCharge(now) ?? (imported ? codeWithoutVat(books.defs.values(), 'purchase')?.code : undefined);
          if (assumed.length > 0 && known && !assumed.includes(known)) {
            // The low rate that was chosen for it stays (B285).
            const ofAssumed = assumed.flatMap((a) => [a, ...[lowRateCodeFor(a, books.defs, books.offered)?.code, lowRateCodeFor(a, books.defs)?.code].filter((c) => c !== undefined)]);
            const codes = new Map(ofAssumed.map((c) => [books.codeIdByCode.get(c)!, books.codeIdByCode.get(atRateOf(c, known, books.defs, books.offered))!]));
            if (current.some((l) => codes.has(l.vatCodeId))) replacedCodes = codes;
          }
        }
      }
      if (!rows && (replacedCodes || data.currency !== undefined || data.fxRateE6 !== undefined)) {
        rows = current.map((l) => ({
          description: l.description,
          ledgerAccountId: l.ledgerAccountId,
          vatCodeId: replacedCodes?.get(l.vatCodeId) ?? l.vatCodeId,
          foreignAmountCents: currency === 'EUR' ? null : (l.foreignAmountCents ?? l.amountCents),
          amountCents: currency === 'EUR' ? (l.amountCents ?? l.foreignAmountCents) : fxRateE6 ? toEuroCents(l.foreignAmountCents ?? l.amountCents ?? 0, fxRateE6) : null,
          vatCents: vatAtRate(l.vatCents),
          documentLineCount: l.documentLineCount,
        }));
      }
    }
    if (rows) await writeLines(tx, ctx, d.id, rows, books);
    return { result: await loadView(tx, ctx, d.id), entityId: d.id, summary: { lines: rows?.length ?? null } };
  });
}

export async function deletePurchaseDocumentDraft(ctx: Ctx, input: { id: string }): Promise<{ id: string }> {
  const { id } = parseInput(z.object({ id: z.uuid() }).strict(), input);
  return mutate(ctx, { action: 'purchase_document.delete', entityType: 'purchase_document', input: { id } }, async (tx) => {
    await lockDraft(tx, ctx, id);
    await tx.delete(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id)));
    return { result: { id }, entityId: id };
  });
}

// ===== Booking =====

/**
 * Books a confirmed draft: the journal entry of paragraph 7 in the same transaction, and the
 * supplier remembers the category and VAT code of the largest line. When a booked document of the
 * supplier has the same invoice number, it refuses until `confirmDuplicate` is given (B71). When the return over
 * its VAT is closed, it is a correction on that quarter and refuses until `vatCorrection` is given (B250).
 */
export async function bookPurchaseDocument(ctx: Ctx, input: { id: string; confirmDuplicate?: boolean; vatCorrection?: boolean; idempotencyKey?: string }): Promise<PurchaseDocument> {
  const { id, confirmDuplicate, vatCorrection, idempotencyKey: key } = parseInput(z.object({ id: z.uuid(), confirmDuplicate: z.boolean().optional(), vatCorrection: z.boolean().optional(), idempotencyKey }).strict(), input);
  return mutate(ctx, { action: 'purchase_document.book', entityType: 'purchase_document', input: { id, confirmDuplicate: confirmDuplicate || undefined, vatCorrection: vatCorrection || undefined }, idempotencyKey: key }, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(app.period_guard_key(${ctx.administrationId}::uuid))`);
    const d = await lockDraft(tx, ctx, id);
    const books = await loadBooks(tx, ctx.administrationId);
    const { creditors, vatPayable, vatReceivable } = books.roles;
    if (!creditors || !vatPayable || !vatReceivable) throw new ServiceError('validation', 'De rekeningen Crediteuren, Te betalen btw en Te vorderen btw ontbreken.');
    if (!d.contactId) throw new ServiceError('validation', 'Kies of maak eerst de leverancier.');
    if (!d.invoiceDate) throw new ServiceError('validation', 'Vul de datum van het stuk in.');
    if (d.currency !== 'EUR' && !d.fxRateE6) throw new ServiceError('validation', `Vul de koers van ${d.currency} in.`);
    // The lock makes two bookings of the same supplier wait for each other, so both cannot miss the other as duplicate.
    const [contact] = await tx.select().from(contacts).where(and(eq(contacts.administrationId, ctx.administrationId), eq(contacts.id, d.contactId))).for('no key update');
    if (!contact) throw notFound('Leverancier');
    const rows = await tx
      .select()
      .from(purchaseDocumentLines)
      .where(and(eq(purchaseDocumentLines.administrationId, ctx.administrationId), eq(purchaseDocumentLines.purchaseDocumentId, id)))
      .orderBy(asc(purchaseDocumentLines.position));
    if (rows.length === 0 || rows.some((l) => l.amountCents === null)) throw new ServiceError('validation', 'Vul de bedragen van alle regels in.');
    // A service from abroad counts on its delivery date (B166) and an import on its day (B286), so those can have VAT with a later invoice.
    const vatDay = vatDayOf(d, rows, books);
    for (const l of rows) checkCodeFitsOn(books.vatSetting, vatDay, books.codeById.get(l.vatCodeId)!);
    let built: ReturnType<typeof buildBooking>;
    try {
      built = buildBooking(d, rows, books);
    } catch (e) {
      if (e instanceof Error && /afwijkende leverdatum/.test(e.message)) throw new ServiceError('validation', e.message);
      mapCoreError(e, d.currency);
    }
    if (!built) throw new Error('A draft with everything filled in has a booking');
    const { lines, totals, entryLines, vatDate } = built;
    const placement = await placeVat(tx, ctx, { vatDate, bookingDate: d.invoiceDate, lines: entryLines, vatCorrection });
    const closed = placement.corrects || vatDate === d.invoiceDate ? null : vatClosedOn(await loadClosedVatRanges(tx, ctx.administrationId), vatDate);
    if (closed) {
      throw new ServiceError('conflict', closedServiceDateText(vatDate, closed, await replacedVatDates(tx, ctx, d), { invoiceDate: d.invoiceDate, nextReturn: await nextReturnOf(tx, ctx, books.vatSetting), returnFollows: vatPeriodOn(books.vatSetting, d.invoiceDate) === 'quarter' }));
    }

    const duplicates = (await duplicatesOf(tx, ctx, d)).filter((m) => m.kind === 'number' && m.document.status === 'booked');
    const paid = await directPaymentOf(tx, ctx, { ...d, totalCents: totals.totalCents }, contact.companyName, vatPeriodOn(books.vatSetting, vatDay), lines.some((l) => books.defs.get(l.vatCode)?.mechanism !== 'none'));
    const doubles = [...duplicates.map(duplicateWarning), ...(paid ? [paid.warning] : [])];
    if (doubles.length > 0 && !confirmDuplicate) throw new DuplicatePurchaseError(doubles);

    await tx
      .update(purchaseDocuments)
      .set({ status: 'booked', subtotalCents: totals.subtotalCents, vatCents: totals.vatCents, totalCents: totals.totalCents, bookedAt: new Date(), bookedByUserId: ctx.userId })
      .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, id)));
    const entry = await insertJournalEntry(tx, ctx.administrationId, {
      date: d.invoiceDate,
      vatDate: placement.vatDate,
      description: ['Inkoop', contact.companyName, d.invoiceNumber].filter(Boolean).join(' ').slice(0, 500),
      sourceType: 'purchase_document',
      purchaseDocumentId: id,
      createdByUserId: ctx.userId,
      createdVia: ctx.source,
      lines: entryLines.map((l) => ({
        ledgerAccountId: l.accountId,
        amountCents: l.amountCents,
        description: l.description ?? null,
        vatCodeId: l.vatCode ? (books.codeIdByCode.get(l.vatCode) ?? null) : null,
        vatRubric: l.vatRubric ?? null,
        vatComponent: l.vatComponent ?? null,
        contactId: l.accountId === creditors ? contact.id : null,
        purchaseDocumentId: l.accountId === creditors ? id : null,
      })),
    });
    await recordVatCorrection(tx, ctx, { entryId: entry.id, placement, lines: entryLines });

    const remember = rememberedDefaults(rows.map((r) => ({ accountId: r.ledgerAccountId, vatCode: r.vatCodeId, amountCents: r.amountCents ?? 0, isCategory: isCategoryAccount(books.accountById.get(r.ledgerAccountId)) })));
    await tx
      .update(contacts)
      .set({ isSupplier: true, ...(remember ? { defaultExpenseAccountId: remember.accountId, defaultPurchaseVatCodeId: remember.vatCode } : {}) })
      .where(and(eq(contacts.administrationId, ctx.administrationId), eq(contacts.id, contact.id)));
    return { result: await loadView(tx, ctx, id), entityId: id, summary: { totalCents: totals.totalCents, entryNo: entry.entryNo, ...(placement.corrects ? { correctsQuarter: quarterRef(placement.corrects) } : {}), ...(duplicates.length > 0 ? { confirmedDuplicateOf: duplicates.map((m) => m.document.id) } : {}), ...(paid ? { confirmedPaymentBookedDirectly: paid.payment.id } : {}) } };
  });
}

/**
 * A booked document paid with private money: D Creditors; C Private deposits (of the partner, in a vof or maatschap), for
 * what is still open. In a stichting or vereniging somebody paid it in advance: C the debt to that person (B147).
 */
export async function registerPrivatePayment(ctx: Ctx, input: { id: string; date?: string; partnerId?: string; idempotencyKey?: string } & PersonInput): Promise<PurchaseDocument> {
  const data = parseInput(z.object({ id: z.uuid(), date: z.iso.date().optional(), partnerId: z.uuid().optional(), contactId: z.uuid().optional(), newPersonName: newPersonNameField.optional(), idempotencyKey }).strict(), input);
  return mutate(ctx, { action: 'purchase_document.private_payment', entityType: 'purchase_document', input: { id: data.id, date: data.date, partnerId: data.partnerId, contactId: data.contactId, newPersonName: data.newPersonName }, idempotencyKey: data.idempotencyKey }, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(app.period_guard_key(${ctx.administrationId}::uuid))`);
    const [d] = await tx.select().from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, data.id))).for('update');
    if (!d) throw notFound('Inkoopstuk');
    const profile = await loadProfile(tx, ctx.administrationId);
    const { words } = profile;
    if (d.status !== 'booked') throw new ServiceError('validation', `Alleen een geboekt inkoopstuk kan ${words.privatePaidBy} betaald zijn.`);
    const books = await loadBooks(tx, ctx.administrationId);
    const { creditors } = books.roles;
    if (!creditors) throw missingAccount('Crediteuren', books.accountRows.some((a) => a.systemRole === 'equity'));
    refusePerson(profile, data);
    const advances = profile.advancesAccount ? await advancesAccount(tx, ctx.administrationId, profile) : null;
    if (advances) await requirePartner(tx, ctx.administrationId, false, data.partnerId);
    const person = advances ? await requirePerson(tx, ctx, data) : null;
    const { deposits: privateDeposits, partner } = advances ? { deposits: advances, partner: null } : await ownerAccounts(tx, ctx, data.partnerId);
    const open = (await openAmounts(tx, ctx.administrationId, [d.id])).get(d.id) ?? 0;
    if (open <= 0) throw new ServiceError('validation', 'Er staat niets meer open op dit inkoopstuk.');
    const date = data.date ?? d.invoiceDate!;
    const lines = buildPrivatePaymentEntry({ amountCents: open, accounts: { creditors, privateDeposits } });
    const entry = await insertJournalEntry(tx, ctx.administrationId, {
      date,
      description: `${words.privatePaid}${partner || person ? ` door ${(partner ?? person)!.name}` : ''}: inkoop ${d.invoiceNumber ?? ''}`.trim().slice(0, 500),
      sourceType: 'private_payment',
      purchaseDocumentId: d.id,
      createdByUserId: ctx.userId,
      createdVia: ctx.source,
      lines: lines.map((l) => ({
        ledgerAccountId: l.accountId,
        amountCents: l.amountCents,
        contactId: l.accountId === creditors ? d.contactId : (person?.id ?? null),
        purchaseDocumentId: l.accountId === creditors ? d.id : null,
      })),
    });
    return { result: await loadView(tx, ctx, d.id), entityId: d.id, summary: { amountCents: open, entryNo: entry.entryNo, ...(partner ? { partnerId: partner.id } : {}), ...(person ? { contactId: person.id } : {}) } };
  });
}

/**
 * Takes back `registerPrivatePayment`, for one registered on the wrong document (B122): reverses every private
 * payment of the document that still counts, on a date in an open period. The document is open again.
 */
export async function reversePrivatePayment(ctx: Ctx, input: { id: string; date: string; idempotencyKey?: string }): Promise<PurchaseDocument> {
  const data = parseInput(z.object({ id: z.uuid(), date: z.iso.date(), idempotencyKey }).strict(), input);
  return mutate(ctx, { action: 'purchase_document.reverse_private_payment', entityType: 'purchase_document', input: { id: data.id, date: data.date }, idempotencyKey: data.idempotencyKey }, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(app.period_guard_key(${ctx.administrationId}::uuid))`);
    const [d] = await tx.select().from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, data.id))).for('update');
    if (!d) throw notFound('Inkoopstuk');
    const payments = await privatePaymentsOf(tx, ctx, d.id);
    if (payments.length === 0) {
      const { words } = await loadProfile(tx, ctx.administrationId);
      throw new ServiceError('validation', `Dit inkoopstuk heeft geen boeking '${words.privatePaid}' om terug te draaien.`);
    }
    if (payments.some((p) => data.date < p.date)) throw new ServiceError('validation', 'Een tegenboeking kan niet eerder gedateerd zijn dan de oorspronkelijke boeking.');
    const paid = await tx.select().from(journalLines).where(and(eq(journalLines.administrationId, ctx.administrationId), inArray(journalLines.entryId, payments.map((p) => p.id))));
    await checkAdvanceLines(tx, ctx, data.date, paid.map((l) => ({ ...l, amountCents: -l.amountCents })), { reversal: true });
    for (const p of payments) {
      const lines = await tx.select().from(journalLines).where(and(eq(journalLines.administrationId, ctx.administrationId), eq(journalLines.entryId, p.id))).orderBy(asc(journalLines.lineNo));
      await insertJournalEntry(tx, ctx.administrationId, {
        date: data.date,
        description: `Tegenboeking van boeking ${p.entryNo}`,
        sourceType: 'private_payment',
        purchaseDocumentId: d.id,
        reversesEntryId: p.id,
        createdByUserId: ctx.userId,
        createdVia: ctx.source,
        lines: lines.map((l) => ({ ledgerAccountId: l.ledgerAccountId, amountCents: -l.amountCents, description: l.description, contactId: l.contactId, purchaseDocumentId: l.purchaseDocumentId })),
      });
    }
    return { result: await loadView(tx, ctx, d.id), entityId: d.id, summary: { reversedEntryNos: payments.map((p) => p.entryNo) } };
  });
}

/** The private payments of a document that were not reversed. */
async function privatePaymentsOf(tx: Tx, ctx: Ctx, id: string): Promise<{ id: string; entryNo: number; date: string }[]> {
  const rows = await tx
    .select({ id: journalEntries.id, entryNo: journalEntries.entryNo, date: journalEntries.date, reverses: journalEntries.reversesEntryId })
    .from(journalEntries)
    .where(and(eq(journalEntries.administrationId, ctx.administrationId), eq(journalEntries.purchaseDocumentId, id), eq(journalEntries.sourceType, 'private_payment')))
    .orderBy(asc(journalEntries.entryNo));
  const reversed = new Set(rows.map((r) => r.reverses));
  return rows.filter((r) => r.reverses === null && !reversed.has(r.id));
}

/**
 * Reverses a booked document: a reversal entry dated in an open period, the document becomes
 * "reversed" and a new draft with the same file and lines replaces it. Without a date it gets the
 * proposed one. The VAT goes out of the quarter it is in, or when that is closed, out of the quarter
 * of the reversal (B242). When the return of that quarter is closed in the app, the reversal is a correction on it and
 * refuses until `vatCorrection` is given (B254). A paid document is refused; reverse the payment first.
 */
export async function reversePurchaseDocument(ctx: Ctx, input: { id: string; date?: string; vatCorrection?: boolean; idempotencyKey?: string }): Promise<PurchaseDocument> {
  const data = parseInput(z.object({ id: z.uuid(), date: z.iso.date().optional(), vatCorrection: z.boolean().optional(), idempotencyKey }).strict(), input);
  return mutate(ctx, { action: 'purchase_document.reverse', entityType: 'purchase_document', input: { id: data.id, date: data.date, vatCorrection: data.vatCorrection || undefined }, idempotencyKey: data.idempotencyKey }, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(app.period_guard_key(${ctx.administrationId}::uuid))`);
    const [d] = await tx.select().from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, data.id))).for('update');
    if (!d) throw notFound('Inkoopstuk');
    if (d.status !== 'booked') throw new ServiceError('validation', 'Alleen een geboekt inkoopstuk kan worden tegengeboekt.');
    if (d.isImported) throw new ServiceError('validation', 'Dit stuk komt uit je vorige pakket en kan niet worden tegengeboekt. Corrigeer het met een memoriaalboeking.');
    const open = (await openAmounts(tx, ctx.administrationId, [d.id])).get(d.id) ?? 0;
    if (open !== d.totalCents) {
      const { words } = await loadProfile(tx, ctx.administrationId);
      const how = (await privatePaymentsOf(tx, ctx, d.id)).length > 0 ? `Draai eerst '${words.privatePaid}' terug.` : 'Draai eerst de betaling terug: boek de bankboeking tegen, of de memoriaalboeking die naar dit stuk verwijst.';
      throw new ServiceError('validation', `Dit inkoopstuk is (deels) betaald. ${how}`);
    }
    const booked = await bookingOf(tx, ctx, d.id);
    if (!booked) throw notFound('Journaalpost');
    const original = booked.entry;
    const proposal = await reversalOf(tx, ctx, booked.entry, 'stuk');
    const date = data.date ?? proposal.date;
    if (date < original.date) throw new ServiceError('validation', 'Een tegenboeking kan niet eerder gedateerd zijn dan de oorspronkelijke boeking.');
    const placement = await placeReversal(tx, ctx, { original, hasVat: booked.hasVat, vatDate: proposal.vatDate ?? date, bookingDate: date, vatCorrection: data.vatCorrection });
    const { vatDate } = placement;
    const lines = await tx.select().from(journalLines).where(and(eq(journalLines.administrationId, ctx.administrationId), eq(journalLines.entryId, original.id))).orderBy(asc(journalLines.lineNo));

    await tx.update(purchaseDocuments).set({ status: 'reversed' }).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.id, d.id)));
    const reversal = await insertJournalEntry(tx, ctx.administrationId, {
      date,
      vatDate,
      description: `Tegenboeking van boeking ${original.entryNo}`,
      sourceType: 'purchase_document',
      purchaseDocumentId: d.id,
      reversesEntryId: original.id,
      createdByUserId: ctx.userId,
      createdVia: ctx.source,
      lines: lines.map((l) => ({
        ledgerAccountId: l.ledgerAccountId,
        amountCents: -l.amountCents,
        description: l.description,
        vatCodeId: l.vatCodeId,
        vatRubric: l.vatRubric as never,
        vatComponent: l.vatComponent as never,
        contactId: l.contactId,
        purchaseDocumentId: l.purchaseDocumentId,
      })),
    });
    await recordVatCorrection(tx, ctx, { entryId: reversal.id, placement, lines });

    const { id: _id, status: _s, bookedAt: _b, bookedByUserId: _u, createdAt: _c, updatedAt: _up, replacesId: _r, ...copy } = d;
    const [draft] = await tx.insert(purchaseDocuments).values({ ...copy, status: 'draft', replacesId: d.id }).returning({ id: purchaseDocuments.id });
    const rows = await tx.select().from(purchaseDocumentLines).where(and(eq(purchaseDocumentLines.administrationId, ctx.administrationId), eq(purchaseDocumentLines.purchaseDocumentId, d.id))).orderBy(asc(purchaseDocumentLines.position));
    if (rows.length) {
      await tx.insert(purchaseDocumentLines).values(rows.map(({ id: _lid, purchaseDocumentId: _p, ...l }) => ({ ...l, purchaseDocumentId: draft!.id })));
    }
    return { result: await loadView(tx, ctx, draft!.id), entityId: draft!.id, summary: { reversed: d.id, entryNo: reversal.entryNo, date, vatDate, ...(placement.corrects ? { correctsQuarter: quarterRef(placement.corrects) } : {}) } };
  });
}
