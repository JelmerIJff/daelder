import { and, eq, getTableColumns, gte, isNull, lte, sql } from 'drizzle-orm';
import type { DirectPayment } from '@/core/purchase-duplicates';
import { today } from '@/core/today';
import { isCorrectable } from '@/core/vat-correction';
import { bankTransactions, contactIbans, periodLocks } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import type { Ctx } from './context';

/** Bank transactions booked as costs or revenue without a document, to compare with a document that comes in later (B71, B123). */

export interface ClosedPeriods {
  locks: number;
  /** Whether a date is closed. Without VAT on the booking a closed VAT quarter does not count. */
  isClosed: (date: string, hasVat?: boolean) => boolean;
  /** Closed, and the VAT cannot be booked as a correction on it either (B250). */
  isFinal: (date: string, hasVat?: boolean) => boolean;
  /** Whether the date lies in a quarter with a return closed in the app that can still be corrected. */
  takesCorrection: (date: string) => boolean;
}

export async function closedPeriods(tx: Tx, ctx: Ctx): Promise<ClosedPeriods> {
  const locks = await tx
    .select({ kind: periodLocks.kind, startDate: periodLocks.startDate, endDate: periodLocks.endDate, vatReturnId: periodLocks.vatReturnId })
    .from(periodLocks)
    .where(and(eq(periodLocks.administrationId, ctx.administrationId), isNull(periodLocks.releasedAt)));
  const isClosed: ClosedPeriods['isClosed'] = (date, hasVat = true) =>
    // A closed fiscal year also closes everything before it (B75).
    locks.some((l) => (l.kind === 'full' ? date <= l.endDate : hasVat && l.startDate <= date && date <= l.endDate));
  const takesCorrection = (date: string) => locks.some((l) => l.vatReturnId !== null && l.startDate <= date && date <= l.endDate && isCorrectable(l.endDate, today()));
  return {
    locks: locks.length,
    isClosed,
    isFinal: (date, hasVat = true) => isClosed(date, false) || (isClosed(date, hasVat) && !takesCorrection(date)),
    takesCorrection,
  };
}

export async function ibansOf(tx: Tx, ctx: Ctx, contactId: string | null): Promise<string[]> {
  if (!contactId) return [];
  const rows = await tx.select({ iban: contactIbans.iban }).from(contactIbans).where(and(eq(contactIbans.administrationId, ctx.administrationId), eq(contactIbans.contactId, contactId)));
  return rows.map((r) => r.iban);
}

/**
 * The transactions in these dates whose current booking is on costs or on revenue. One that is matched to a
 * document, or booked as private, transfer or VAT payment, is not among them.
 */
export async function directlyBooked(tx: Tx, ctx: Ctx, side: 'costs' | 'revenue', from: string, to: string): Promise<(DirectPayment & { hasVat: boolean })[]> {
  const lines = sql`from journal_lines l where l.administration_id = ${ctx.administrationId} and l.entry_id = ${bankTransactions.journalEntryId}`;
  // Input VAT is rubric 5b, on costs and on assets.
  const vat = side === 'costs' ? sql`l.vat_rubric = '5b'` : sql`l.vat_component = 'vat' and l.vat_rubric <> '5b'`;
  const booked = side === 'costs' ? sql`(a.type = 'expense' or l.vat_rubric = '5b')` : sql`a.type = 'revenue'`;
  const rows = await tx
    .select({
      ...getTableColumns(bankTransactions),
      vatCents: sql<number>`(select coalesce(sum(l.amount_cents), 0)::int ${lines} and ${vat})`,
      hasVat: sql<boolean>`exists (select 1 ${lines} and l.vat_rubric is not null)`,
    })
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.administrationId, ctx.administrationId),
        gte(bankTransactions.bookingDate, from),
        lte(bankTransactions.bookingDate, to),
        sql`exists (select 1 from journal_lines l join ledger_accounts a on a.administration_id = l.administration_id and a.id = l.ledger_account_id
                     where l.administration_id = ${ctx.administrationId} and l.entry_id = ${bankTransactions.journalEntryId} and ${booked})`,
        sql`not exists (select 1 ${lines} and (l.purchase_document_id is not null or l.sales_invoice_id is not null))`,
      ),
    );
  return rows.map((t) => ({
    id: t.id,
    bookingDate: t.bookingDate,
    amountCents: t.amountCents,
    counterpartyName: t.counterpartyName,
    counterpartyIban: t.counterpartyIban,
    text: [t.description, t.paymentReference, t.endToEndId].filter(Boolean).join(' '),
    vatCents: t.vatCents,
    hasVat: t.hasVat,
  }));
}
