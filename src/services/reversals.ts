import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { type ClosedDates, type EntryReversal, type ReversibleEntry, entryReversal } from '@/core/reversal';
import { today } from '@/core/today';
import { vatClosedOn } from '@/core/vat-period';
import { type journalEntries, journalLines, ledgerAccounts } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import type { Ctx } from './context';
import { closedPeriods } from './direct-payments';
import { loadClosedVatRanges } from './vat-period';

/** What reversing a booking would do now (B242): the same for the screen, an MCP client and the reversal itself. */

export const reversalSchema = z.object({
  date: z.string().describe('Voorgestelde datum: die van de boeking zolang die periode open is, anders vandaag.'),
  vatDate: z.string().nullable().describe('Btw-datum van de tegenboeking: die van de boeking. Null zonder btw voor de aangifte, of als die periode geen btw meer kan krijgen; dan telt de datum van de tegenboeking.'),
  notice: z.string().nullable().describe('Wat de gebruiker vooraf moet weten als de btw in een ander kwartaal wordt gecorrigeerd dan waarin ze staat.'),
});

type EntryRow = typeof journalEntries.$inferSelect;

/** Whether an entry has VAT for a return, or only touches the VAT accounts. The same lines as the database guards in a closed VAT period. */
export async function vatOfEntry(tx: Tx, ctx: Ctx, entryId: string): Promise<ReversibleEntry['vat']> {
  const lines = await tx
    .select({ rubric: journalLines.vatRubric })
    .from(journalLines)
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, journalLines.administrationId), eq(ledgerAccounts.id, journalLines.ledgerAccountId)))
    .where(and(eq(journalLines.administrationId, ctx.administrationId), eq(journalLines.entryId, entryId), or(isNotNull(journalLines.vatRubric), inArray(ledgerAccounts.systemRole, ['vat_payable', 'vat_receivable']))));
  if (lines.length === 0) return 'none';
  return lines.some((l) => l.rubric !== null) ? 'return' : 'accounts';
}

export async function loadClosedDates(tx: Tx, ctx: Ctx): Promise<ClosedDates> {
  const { isClosed } = await closedPeriods(tx, ctx);
  const vatRanges = await loadClosedVatRanges(tx, ctx.administrationId);
  return { entriesOn: (date) => isClosed(date, false), vatOn: (date) => vatClosedOn(vatRanges, date) };
}

/** `closed` is given when several entries are read at once. */
export async function reversalOf(tx: Tx, ctx: Ctx, entry: Pick<EntryRow, 'id' | 'date' | 'vatDate'>, what: 'stuk' | 'boeking', closed?: ClosedDates): Promise<EntryReversal> {
  return entryReversal({ date: entry.date, vatDate: entry.vatDate, vat: await vatOfEntry(tx, ctx, entry.id) }, closed ?? (await loadClosedDates(tx, ctx)), today(), what);
}
