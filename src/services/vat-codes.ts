import { and, asc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RUBRICS } from '@/core/vat';
import { isStandardCodeWithoutVat } from '@/core/vat-period';
import { type VatCodeError, validateVatCodeDef, vatCodeErrorText } from '@/core/vat-validation';
import { bookingRules, contacts, ledgerAccounts, products, purchaseDocumentLines, purchaseDocuments, salesInvoiceLines, salesInvoices, vatCodes } from '@/db/schema/public';
import { type Ctx, ServiceError, notFound } from './context';
import { type ListInput, type Page, listInput } from './pagination';
import { mutate, parseInput, read } from './run';
import { requireVatReturns } from './vat-period';

const rubric = z.enum(RUBRICS);

function refuse(errors: VatCodeError[], mappingText: string): void {
  if (errors.length > 0) throw new ServiceError('validation', vatCodeErrorText(errors, mappingText), errors);
}

export const vatCodeSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  direction: z.enum(['sales', 'purchase']),
  rateBps: z.number().int(),
  mechanism: z.enum(['charged', 'reverse_charge', 'none']),
  baseRubric: rubric.nullable(),
  vatRubric: rubric.nullable(),
  deductionRubric: rubric.nullable(),
  periodBasis: z.enum(['invoice_date', 'delivery_date']),
  requiresCustomerVatId: z.boolean(),
  invoiceNote: z.string().nullable(),
  archived: z.boolean(),
});
export type VatCode = z.infer<typeof vatCodeSchema>;

const columns = {
  id: vatCodes.id,
  code: vatCodes.code,
  name: vatCodes.name,
  direction: vatCodes.direction,
  rateBps: vatCodes.rateBps,
  mechanism: vatCodes.mechanism,
  baseRubric: vatCodes.baseRubric,
  vatRubric: vatCodes.vatRubric,
  deductionRubric: vatCodes.deductionRubric,
  periodBasis: vatCodes.periodBasis,
  requiresCustomerVatId: vatCodes.requiresCustomerVatId,
  invoiceNote: vatCodes.invoiceNote,
  archivedAt: vatCodes.archivedAt,
};

type Row = { [K in keyof typeof columns]: (typeof columns)[K]['_']['data'] | ((typeof columns)[K]['_']['notNull'] extends true ? never : null) };

function toDto(r: Row): VatCode {
  const { archivedAt, ...rest } = r;
  return vatCodeSchema.parse({ ...rest, archived: archivedAt !== null });
}

/** VAT codes ordered by code; `cursor` is the last code of the previous page. */
export async function listVatCodes(ctx: Ctx, input: ListInput = {}): Promise<Page<VatCode>> {
  const q = parseInput(listInput, input);
  return read(ctx, async (tx) => {
    await requireVatReturns(tx, ctx.administrationId);
    const rows = await tx
      .select(columns)
      .from(vatCodes)
      .where(and(eq(vatCodes.administrationId, ctx.administrationId), q.includeArchived ? undefined : isNull(vatCodes.archivedAt), q.cursor ? gt(vatCodes.code, q.cursor) : undefined))
      .orderBy(asc(vatCodes.code))
      .limit(q.limit + 1);
    const items = rows.slice(0, q.limit).map(toDto);
    return { items, nextCursor: rows.length > q.limit ? (items.at(-1)?.code ?? null) : null };
  });
}

/** Where a VAT code can still be in use, and how often. */
export const VAT_CODE_USES = ['products', 'contacts', 'ledgerAccounts', 'bookingRules', 'salesInvoiceDrafts', 'purchaseDocumentDrafts'] as const;
export type VatCodeUses = Record<(typeof VAT_CODE_USES)[number], number>;

/**
 * Where each VAT code would still come from after it is archived (B298), by its id; a code that is used nowhere is left
 * out. Products, contacts and ledger accounts count when they are not archived themselves, and booking rules also when
 * they are switched off. A draft counts once, however many of its lines have the code.
 */
export async function getVatCodeUses(ctx: Ctx): Promise<Record<string, VatCodeUses>> {
  return read(ctx, async (tx) => {
    const own = ctx.administrationId;
    const n = sql<number>`count(*)::int`;
    const counted: Record<keyof VatCodeUses, { id: string | null; n: number }[]> = {
      products: await tx.select({ id: products.vatCodeId, n }).from(products).where(and(eq(products.administrationId, own), isNull(products.archivedAt))).groupBy(products.vatCodeId),
      contacts: [
        ...(await tx.select({ id: contacts.defaultSalesVatCodeId, n }).from(contacts).where(and(eq(contacts.administrationId, own), isNull(contacts.archivedAt), isNotNull(contacts.defaultSalesVatCodeId))).groupBy(contacts.defaultSalesVatCodeId)),
        ...(await tx.select({ id: contacts.defaultPurchaseVatCodeId, n }).from(contacts).where(and(eq(contacts.administrationId, own), isNull(contacts.archivedAt), isNotNull(contacts.defaultPurchaseVatCodeId))).groupBy(contacts.defaultPurchaseVatCodeId)),
      ],
      ledgerAccounts: await tx.select({ id: ledgerAccounts.defaultVatCodeId, n }).from(ledgerAccounts).where(and(eq(ledgerAccounts.administrationId, own), isNull(ledgerAccounts.archivedAt), isNotNull(ledgerAccounts.defaultVatCodeId))).groupBy(ledgerAccounts.defaultVatCodeId),
      bookingRules: await tx.select({ id: bookingRules.vatCodeId, n }).from(bookingRules).where(and(eq(bookingRules.administrationId, own), isNotNull(bookingRules.vatCodeId))).groupBy(bookingRules.vatCodeId),
      salesInvoiceDrafts: await tx
        .select({ id: salesInvoiceLines.vatCodeId, n: sql<number>`count(distinct ${salesInvoices.id})::int` })
        .from(salesInvoiceLines)
        .innerJoin(salesInvoices, and(eq(salesInvoices.administrationId, salesInvoiceLines.administrationId), eq(salesInvoices.id, salesInvoiceLines.invoiceId)))
        .where(and(eq(salesInvoiceLines.administrationId, own), eq(salesInvoices.status, 'draft')))
        .groupBy(salesInvoiceLines.vatCodeId),
      purchaseDocumentDrafts: await tx
        .select({ id: purchaseDocumentLines.vatCodeId, n: sql<number>`count(distinct ${purchaseDocuments.id})::int` })
        .from(purchaseDocumentLines)
        .innerJoin(purchaseDocuments, and(eq(purchaseDocuments.administrationId, purchaseDocumentLines.administrationId), eq(purchaseDocuments.id, purchaseDocumentLines.purchaseDocumentId)))
        .where(and(eq(purchaseDocumentLines.administrationId, own), eq(purchaseDocuments.status, 'draft')))
        .groupBy(purchaseDocumentLines.vatCodeId),
    };
    const uses: Record<string, VatCodeUses> = {};
    for (const use of VAT_CODE_USES) {
      for (const { id, n: found } of counted[use]) {
        if (id) (uses[id] ??= { products: 0, contacts: 0, ledgerAccounts: 0, bookingRules: 0, salesInvoiceDrafts: 0, purchaseDocumentDrafts: 0 })[use] += found;
      }
    }
    return uses;
  });
}

/** What a person types, with what to say when it is wrong. */
const TYPED = {
  code: 'Een code heeft 1 tot 12 tekens: hoofdletters, cijfers, - en _.',
  name: 'Vul een naam in, van hoogstens 200 tekens.',
  rateBps: 'Het tarief ligt tussen 0% en 100%.',
  invoiceNote: 'De tekst op de factuur heeft hoogstens 200 tekens.',
};
const nameInput = z.string().trim().min(1, TYPED.name).max(200, TYPED.name);
const rateInput = z.number().int().min(0, TYPED.rateBps).max(10000, TYPED.rateBps);
const noteInput = z.string().max(200, TYPED.invoiceNote).nullable();

/** parseInput, where the message itself says which typed field is wrong. */
function parseTyped<T>(schema: Parameters<typeof parseInput<T>>[0], input: unknown): T {
  try {
    return parseInput(schema, input);
  } catch (e) {
    const issues = e instanceof ServiceError && Array.isArray(e.details) ? (e.details as { message: string }[]) : [];
    const said = Object.values(TYPED).filter((text) => issues.some((i) => i.message === text));
    throw said.length > 0 && said.length === issues.length ? new ServiceError('validation', said.join(' ')) : e;
  }
}

export const createVatCodeInput = z
  .object({
    code: z.string().regex(/^[A-Z0-9_-]{1,12}$/, TYPED.code),
    name: nameInput,
    direction: z.enum(['sales', 'purchase']),
    rateBps: rateInput,
    mechanism: z.enum(['charged', 'reverse_charge', 'none']),
    baseRubric: rubric.nullable().default(null),
    vatRubric: rubric.nullable().default(null),
    deductionRubric: rubric.nullable().default(null),
    periodBasis: z.enum(['invoice_date', 'delivery_date']).default('invoice_date'),
    requiresCustomerVatId: z.boolean().default(false),
    invoiceNote: noteInput.default(null),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();

export async function createVatCode(ctx: Ctx, input: z.input<typeof createVatCodeInput>): Promise<VatCode> {
  const { idempotencyKey, ...data } = parseTyped(createVatCodeInput, input);
  refuse(validateVatCodeDef(data), 'De rubrieken passen niet bij richting en mechanisme van de btw-code.');
  return mutate(ctx, { action: 'vat_code.create', entityType: 'vat_code', input: data, idempotencyKey }, async (tx) => {
    await requireVatReturns(tx, ctx.administrationId);
    const [row] = await tx.insert(vatCodes).values({ administrationId: ctx.administrationId, ...data }).returning(columns);
    if (!row) throw new Error('insert returned nothing');
    return { result: toDto(row), entityId: row.id, summary: { code: row.code } };
  });
}

export const updateVatCodeInput = z
  .object({
    id: z.uuid(),
    name: nameInput.optional(),
    invoiceNote: noteInput.optional(),
    rateBps: rateInput.optional(),
    archived: z.boolean().optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();

/** Rate and mapping can only change while the code is unused (database trigger). What reverse charge needs on the invoice stays (B235). */
export async function updateVatCode(ctx: Ctx, input: z.input<typeof updateVatCodeInput>): Promise<VatCode> {
  const { idempotencyKey, id, archived, ...data } = parseTyped(updateVatCodeInput, input);
  return mutate(ctx, { action: 'vat_code.update', entityType: 'vat_code', input: { id, archived, ...data }, idempotencyKey }, async (tx) => {
    await requireVatReturns(tx, ctx.administrationId);
    if (archived) {
      const [current] = await tx.select({ code: vatCodes.code }).from(vatCodes).where(and(eq(vatCodes.administrationId, ctx.administrationId), eq(vatCodes.id, id)));
      if (current && isStandardCodeWithoutVat(current.code)) throw new ServiceError('validation', `Btw-code ${current.code} is niet te archiveren: de app zet hem zelf op regels zonder btw.`);
    }
    if (data.rateBps !== undefined || data.invoiceNote !== undefined) {
      const [current] = await tx.select().from(vatCodes).where(and(eq(vatCodes.administrationId, ctx.administrationId), eq(vatCodes.id, id)));
      if (!current) throw notFound('Btw-code');
      const { rateBps = current.rateBps, invoiceNote = current.invoiceNote } = data;
      const errors = validateVatCodeDef({ ...(current as unknown as Parameters<typeof validateVatCodeDef>[0]), rateBps, invoiceNote });
      // An update cannot change whether the VAT id is asked for, so that must not keep an old code from getting its text.
      refuse(errors.filter((e) => e !== 'sales_3b_needs_customer_vat_id'), 'Dit tarief past niet bij het mechanisme van de btw-code.');
    }
    const [row] = await tx
      .update(vatCodes)
      .set({ ...data, ...(archived === undefined ? {} : { archivedAt: archived ? new Date() : null }) })
      .where(and(eq(vatCodes.administrationId, ctx.administrationId), eq(vatCodes.id, id)))
      .returning(columns);
    if (!row) throw notFound('Btw-code');
    return { result: toDto(row), entityId: row.id, summary: { fields: Object.keys(data), archived } };
  });
}
