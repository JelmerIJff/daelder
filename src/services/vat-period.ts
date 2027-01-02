import { and, desc, eq, gte, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { addDays, formatDateNl } from '@/core/sales-invoice';
import { purchaseLinesWithVatIncluded, toEuroCents } from '@/core/purchase';
import { type VatCodeDef, type VatDirection, vatCodeMap } from '@/core/vat';
import { quarterOf } from '@/core/vat-closing';
import { type ClosedVatRange, VAT_ACCOUNT_ROLES, type VatLineOfDocument, type VatPeriod, type VatSetting, belongsInVatReturn, codeWithoutVat, documentWithVatLeft, noVatAfterText, vatPeriodOn } from '@/core/vat-period';
import { administrations, journalEntries, journalLines, ledgerAccounts, ledgerImports, manualEntries, periodLocks, products, purchaseDocumentLines, purchaseDocuments, salesInvoiceLines, salesInvoices, vatCodes, vatReturns } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type Ctx, ServiceError, notFound } from './context';
import { hasBookings } from './legal-form';
import { read } from './run';

/** Whether the administration files VAT returns (B82), and what follows from it for the services. */

const NONE = 'Deze administratie doet geen btw-aangifte.';
export const VAT_PERIOD_FIXED = 'Er is al geboekt of een btw-kwartaal afgesloten, dus de keuze voor wel of geen btw-aangifte ligt vast.';

/** A refusal of a change of the choice for VAT returns, or of the day they stop: a form knows by `about` which field it is. */
export class VatSettingError extends ServiceError {
  constructor(
    public readonly about: 'vatPeriod' | 'vatExemptFrom',
    message: string,
  ) {
    super('validation', message);
  }
}

export async function loadVatSetting(tx: Tx, administrationId: string): Promise<VatSetting> {
  const [row] = await tx.select({ vatPeriod: administrations.vatPeriod, vatExemptFrom: administrations.vatExemptFrom }).from(administrations).where(eq(administrations.id, administrationId));
  if (!row) throw notFound('Administratie');
  return row;
}

export async function loadVatPeriod(tx: Tx, administrationId: string): Promise<VatPeriod> {
  return (await loadVatSetting(tx, administrationId)).vatPeriod;
}

/** The choice with the day without returns (B270), for a form that says how a date is booked. */
export function getVatSetting(ctx: Ctx): Promise<VatSetting> {
  return read(ctx, (tx) => loadVatSetting(tx, ctx.administrationId));
}

export function getVatPeriod(ctx: Ctx): Promise<VatPeriod> {
  return read(ctx, (tx) => loadVatPeriod(tx, ctx.administrationId));
}

/**
 * The dates that take no VAT entries any more: closed quarters, everything up to a closed fiscal year (B75), an
 * imported period (B39) and everything before the start of the books. A quarter with a return closed here is marked:
 * a booking on it can be a correction (B250).
 */
export async function loadClosedVatRanges(tx: Tx, administrationId: string): Promise<ClosedVatRange[]> {
  const locks = await tx
    .select({ kind: periodLocks.kind, from: periodLocks.startDate, to: periodLocks.endDate, vatReturnId: periodLocks.vatReturnId })
    .from(periodLocks)
    .where(and(eq(periodLocks.administrationId, administrationId), isNull(periodLocks.releasedAt)));
  const imports = await tx.select({ format: ledgerImports.format, from: ledgerImports.periodStart, to: ledgerImports.periodEnd }).from(ledgerImports).where(eq(ledgerImports.administrationId, administrationId));
  const [adm] = await tx.select({ start: administrations.bookkeepingStartDate }).from(administrations).where(eq(administrations.id, administrationId));
  const beforeStart = 'die periode ligt voor de start van je boekhouding in Daelder';
  return [
    ...locks.map((l) => ({ from: l.kind === 'full' ? '' : l.from, to: l.to, reason: 'de btw van die periode is al afgesloten', isReturn: l.vatReturnId !== null, isYear: l.kind === 'full' })),
    ...imports.map((i) => (i.format === 'opening_balance' ? { from: '', to: i.to, reason: beforeStart } : { from: i.from, to: i.to, reason: 'die periode is geïmporteerd uit een auditfile' })),
    // With an import the database takes nothing from before it either (B259).
    ...(adm?.start ? [{ from: '', to: addDays(adm.start, -1), reason: beforeStart, isStartOnly: imports.length === 0 }] : []),
  ];
}

/** The same for a screen that shows where the VAT of a draft will go. */
export function getClosedVatRanges(ctx: Ctx): Promise<ClosedVatRange[]> {
  return read(ctx, (tx) => loadClosedVatRanges(tx, ctx.administrationId));
}

/** After the first booking or closed VAT quarter the choice for returns cannot change (B82). */
async function choiceIsFixed(tx: Tx, administrationId: string): Promise<boolean> {
  const [vatReturn] = await tx.select({ id: vatReturns.id }).from(vatReturns).where(eq(vatReturns.administrationId, administrationId)).limit(1);
  return !!vatReturn || (await hasBookings(tx, administrationId));
}

export function isVatPeriodFixed(ctx: Ctx): Promise<boolean> {
  return read(ctx, (tx) => choiceIsFixed(tx, ctx.administrationId));
}

/** For everything that is about VAT itself: codes, the return, the EC sales list and quarters. */
export async function requireVatReturns(tx: Tx, administrationId: string): Promise<void> {
  if ((await loadVatPeriod(tx, administrationId)) === 'none') {
    throw new ServiceError('validation', `${NONE} Er zijn dus geen btw-codes, btw-kwartalen en btw-overzicht. Bedragen zijn inclusief btw: laat de btw-code overal weg.`);
  }
}

/** Refuses a VAT code that ends up in a return when there are no returns. `where` starts the message, like "Regel 1: ". */
export function checkCodeFits(period: VatPeriod, code: Parameters<typeof belongsInVatReturn>[0], where = ''): void {
  if (period === 'none' && belongsInVatReturn(code)) {
    throw new ServiceError('validation', `${where}${where ? NONE.replace('Deze', 'deze') : NONE} Laat de btw-code weg en vul bedragen in inclusief btw.`);
  }
}

/** The refusal of a booking with VAT from the day without returns (B270). */
export const noVatAfter = (from: string) => new ServiceError('validation', noVatAfterText(from));

/** checkCodeFits for a document whose VAT belongs on `date`: from the day without returns it has none (B270). */
export function checkCodeFitsOn(setting: VatSetting, date: string | null, code: Parameters<typeof belongsInVatReturn>[0], where = ''): void {
  checkCodeFits(setting.vatPeriod, code, where);
  if (vatPeriodOn(setting, date) === 'none' && belongsInVatReturn(code)) throw noVatAfter(setting.vatExemptFrom!);
}

/** Refuses a VAT account when there are no VAT returns: VAT belongs in the costs (B115). */
export function checkAccountFits(period: VatPeriod, account: { code: string; name: string; systemRole: string | null }): void {
  if (period === 'none' && VAT_ACCOUNT_ROLES.has(account.systemRole)) {
    throw new ServiceError('validation', `${NONE} Op ${account.code} ${account.name} kun je dus niet boeken: btw hoort bij de kosten, op dezelfde rekening als de inkoop.`);
  }
}

/** checkCodeFits for ids from an input; an unknown id is left to the foreign key. */
export async function checkCodeIdsFit(tx: Tx, administrationId: string, ids: readonly (string | null | undefined)[]): Promise<void> {
  const wanted = ids.filter((id): id is string => !!id);
  if (wanted.length === 0) return;
  const period = await loadVatPeriod(tx, administrationId);
  if (period !== 'none') return;
  const rows = await tx.select().from(vatCodes).where(and(eq(vatCodes.administrationId, administrationId), inArray(vatCodes.id, wanted)));
  for (const c of rows) checkCodeFits(period, c);
}

/** The code without VAT for this direction, which every line gets when there are no VAT returns. */
export function noVatCode<T extends Parameters<typeof belongsInVatReturn>[0]>(codes: Iterable<T>, direction: VatDirection): T {
  const code = codeWithoutVat(codes, direction);
  if (!code) throw new ServiceError('validation', 'De btw-code zonder btw ontbreekt in deze administratie.');
  return code;
}

/**
 * What the stored default codes of products, contacts, rules and ledger accounts count as. Without VAT returns
 * they are ignored, not deleted: a change of the choice before the first booking brings them back.
 */
export async function vatDefaults(tx: Tx, administrationId: string): Promise<{ stored: boolean; salesId: string | null }> {
  if ((await loadVatPeriod(tx, administrationId)) === 'quarter') return { stored: true, salesId: null };
  const rows = await tx.select().from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
  return { stored: false, salesId: noVatCode(rows, 'sales').id };
}

/**
 * Changes the choice, until the first booking (B82, O13). The caller holds the period guard and updates the
 * administration itself. Drafts lose their VAT when the returns stop: a purchase then has the amount including VAT.
 */
export async function changeVatPeriod(tx: Tx, administrationId: string, next: VatPeriod): Promise<void> {
  if (next === (await loadVatPeriod(tx, administrationId))) return;
  if (await choiceIsFixed(tx, administrationId)) throw new VatSettingError('vatPeriod', VAT_PERIOD_FIXED);
  if (next === 'quarter') {
    const [sale] = await tx.select({ id: salesInvoiceLines.id }).from(salesInvoiceLines).where(eq(salesInvoiceLines.administrationId, administrationId)).limit(1);
    const [purchase] = await tx.select({ id: purchaseDocumentLines.id }).from(purchaseDocumentLines).where(eq(purchaseDocumentLines.administrationId, administrationId)).limit(1);
    if (sale || purchase) throw new VatSettingError('vatPeriod', 'Er staan nog concepten zonder btw. Verwijder eerst de conceptfacturen en de conceptinkopen; daarna kun je kiezen voor btw-aangifte per kwartaal.');
    // A product made without VAT returns has the code without VAT, which nobody chose (B113).
    const codes = await tx.select().from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
    const withoutVat = await tx.select({ name: products.name }).from(products).where(and(eq(products.administrationId, administrationId), eq(products.vatCodeId, noVatCode(codes, 'sales').id), isNull(products.archivedAt))).orderBy(products.name);
    if (withoutVat.length > 0) {
      const names = withoutVat.slice(0, 5).map((p) => p.name).join(', ') + (withoutVat.length > 5 ? ` en nog ${withoutVat.length - 5}` : '');
      throw new VatSettingError('vatPeriod', `Deze producten hebben geen btw: ${names}. Archiveer ze eerst, kies dan btw-aangifte per kwartaal, en zet ze daarna terug met de juiste btw-code.`);
    }
    return;
  }
  const codes = await tx.select().from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
  await tx.update(salesInvoiceLines).set({ vatCodeId: noVatCode(codes, 'sales').id, vatRateBps: 0 }).where(eq(salesInvoiceLines.administrationId, administrationId));
  await tx.update(salesInvoices).set({ vatCents: 0, totalCents: sql`${salesInvoices.subtotalCents}` }).where(and(eq(salesInvoices.administrationId, administrationId), eq(salesInvoices.status, 'draft')));

  const defs = vatCodeMap(codes as unknown as VatCodeDef[]);
  const codeById = new Map(codes.map((c) => [c.id, c.code]));
  const purchaseCode = noVatCode(codes, 'purchase').id;
  const drafts = await tx.select({ id: purchaseDocuments.id, fxRateE6: purchaseDocuments.fxRateE6 }).from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, administrationId), eq(purchaseDocuments.status, 'draft')));
  for (const d of drafts) {
    const rows = await tx.select().from(purchaseDocumentLines).where(and(eq(purchaseDocumentLines.administrationId, administrationId), eq(purchaseDocumentLines.purchaseDocumentId, d.id)));
    if (rows.length === 0) continue;
    const included = (amount: (l: (typeof rows)[number]) => number | null, vatCents: (l: (typeof rows)[number]) => number | null) =>
      rows.some((l) => amount(l) === null) ? rows.map(amount) : purchaseLinesWithVatIncluded(rows.map((l) => ({ amountCents: amount(l)!, vatCode: codeById.get(l.vatCodeId)!, vatCents: vatCents(l) })), defs);
    const foreign = included((l) => l.foreignAmountCents, () => null);
    // Euro amounts of a foreign document follow from the rate, as when the draft is saved (B24).
    const euro = d.fxRateE6 && foreign.every((x) => x !== null) ? foreign.map((x) => toEuroCents(x!, d.fxRateE6!)) : included((l) => l.amountCents, (l) => l.vatCents);
    for (const [i, l] of rows.entries()) {
      await tx.update(purchaseDocumentLines).set({ vatCodeId: purchaseCode, vatCents: null, documentLineCount: 1, amountCents: euro[i]!, foreignAmountCents: foreign[i]! }).where(and(eq(purchaseDocumentLines.administrationId, administrationId), eq(purchaseDocumentLines.id, l.id)));
    }
    const sum = (xs: (number | null)[]) => (xs.some((x) => x === null) ? null : xs.reduce<number>((a, x) => a + x!, 0));
    const total = sum(euro);
    await tx
      .update(purchaseDocuments)
      .set({ subtotalCents: total, vatCents: total === null ? null : 0, totalCents: total, totalForeignCents: sum(foreign) })
      .where(and(eq(purchaseDocuments.administrationId, administrationId), eq(purchaseDocuments.id, d.id)));
  }

  const memoriaal = await tx.select({ id: manualEntries.id, lines: manualEntries.lines }).from(manualEntries).where(and(eq(manualEntries.administrationId, administrationId), eq(manualEntries.status, 'draft')));
  for (const m of memoriaal) {
    const lines = (m.lines as Record<string, unknown>[]).map((l) => ({ ...l, vatCodeId: null }));
    await tx.update(manualEntries).set({ lines, updatedAt: new Date() }).where(and(eq(manualEntries.administrationId, administrationId), eq(manualEntries.id, m.id)));
  }
}

/** The lines of the entries with VAT from a day on that belong to no return of before it, in the order of booking. */
async function loadVatFrom(tx: Tx, administrationId: string, day: string): Promise<(VatLineOfDocument & { entryNo: number; date: string })[]> {
  const rows = await tx
    .select({
      entryNo: journalEntries.entryNo,
      date: journalEntries.date,
      document: sql<string>`coalesce(${salesInvoices.creditedInvoiceId}, ${salesInvoices.id}, ${journalEntries.reversesEntryId}, ${journalEntries.id})`,
      amountCents: journalLines.amountCents,
      vatRubric: journalLines.vatRubric,
      vatComponent: journalLines.vatComponent,
      systemRole: ledgerAccounts.systemRole,
    })
    .from(journalEntries)
    .innerJoin(journalLines, and(eq(journalLines.administrationId, journalEntries.administrationId), eq(journalLines.entryId, journalEntries.id)))
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, journalLines.administrationId), eq(ledgerAccounts.id, journalLines.ledgerAccountId)))
    .leftJoin(salesInvoices, and(eq(salesInvoices.administrationId, journalEntries.administrationId), eq(salesInvoices.id, journalEntries.salesInvoiceId)))
    .where(and(eq(journalEntries.administrationId, administrationId), gte(journalEntries.vatDate, day), sql`app.has_vat_without_return(${journalEntries.administrationId}, ${journalEntries.id})`))
    .orderBy(journalEntries.entryNo, journalLines.lineNo);
  return rows;
}

/**
 * Checks a change of the day without returns (B270) and of the start of the bookkeeping next to it. The caller holds the
 * period guard when the day changes, and updates the administration itself. The database checks the same (0052).
 */
export async function checkVatExemptFrom(tx: Tx, administrationId: string, next: { vatPeriod: VatPeriod; vatExemptFrom: string | null; bookkeepingStartDate: string | null }): Promise<void> {
  const { vatExemptFrom: old } = await loadVatSetting(tx, administrationId);
  const day = next.vatExemptFrom;
  if (day !== old) {
    if (old !== null) {
      const reversal = alias(journalEntries, 'reversal');
      const [booked] = await tx
        .select({ id: journalEntries.id })
        .from(journalEntries)
        .where(
          and(
            eq(journalEntries.administrationId, administrationId),
            or(gte(journalEntries.date, old), gte(journalEntries.vatDate, old)),
            isNull(journalEntries.reversesEntryId),
            notExists(tx.select({ id: reversal.id }).from(reversal).where(and(eq(reversal.administrationId, administrationId), eq(reversal.reversesEntryId, journalEntries.id)))),
          ),
        )
        .limit(1);
      if (booked) throw new VatSettingError('vatExemptFrom', `Er is al geboekt vanaf ${formatDateNl(old)}, dus deze datum ligt vast. Boek eerst tegen wat je vanaf die dag hebt geboekt.`);
    }
    if (day !== null) {
      if (next.vatPeriod === 'none') throw new VatSettingError('vatExemptFrom', `${NONE} Een datum waarop de aangifte stopt is dan niet nodig.`);
      if (quarterOf(day).start !== day) throw new VatSettingError('vatExemptFrom', 'Kies de eerste dag van een kwartaal: 1 januari, 1 april, 1 juli of 1 oktober.');
      const [closed] = await tx
        .select({ end: vatReturns.periodEnd })
        .from(vatReturns)
        .where(and(eq(vatReturns.administrationId, administrationId), eq(vatReturns.kind, 'return'), isNull(vatReturns.reopenedAt), gte(vatReturns.periodEnd, day)))
        .orderBy(desc(vatReturns.periodEnd))
        .limit(1);
      if (closed) throw new VatSettingError('vatExemptFrom', `De btw-aangifte tot en met ${formatDateNl(closed.end)} is al afgesloten. Kies een datum daarna.`);
      const withVat = documentWithVatLeft(await loadVatFrom(tx, administrationId, day));
      if (withVat) {
        throw new VatSettingError(
          'vatExemptFrom',
          `Er is al met btw geboekt vanaf ${formatDateNl(day)}, zoals boeking ${withVat.entryNo} van ${formatDateNl(withVat.date)}. Boek die boekingen tegen of crediteer die facturen, en boek ze opnieuw zonder btw. Daarna kun je deze datum kiezen.`,
        );
      }
    }
  }
  if (day !== null && next.bookkeepingStartDate !== null && day < next.bookkeepingStartDate) {
    throw new VatSettingError('vatExemptFrom', `Je boekhouding begint op ${formatDateNl(next.bookkeepingStartDate)}. De dag vanaf wanneer je geen btw-aangifte meer doet, ligt daar niet voor.`);
  }
}

/**
 * The VAT code fields of an input for a product, contact or ledger account. Refuses a code that needs a return;
 * without VAT returns the fields are left out, so that the stored codes stay as they are (see vatDefaults).
 */
export async function acceptVatFields<T extends object>(tx: Tx, administrationId: string, data: T, fields: readonly (keyof T)[]): Promise<T> {
  await checkCodeIdsFit(tx, administrationId, fields.map((f) => data[f] as string | null | undefined));
  if ((await loadVatPeriod(tx, administrationId)) === 'quarter') return data;
  return Object.fromEntries(Object.entries(data).filter(([k]) => !(fields as readonly string[]).includes(k))) as T;
}
