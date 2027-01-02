import { and, asc, eq, inArray, isNull, min } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { closedYearsFrom } from '@/core/vat-closing';
import { type CorrectionSource, afterTermText, choiceNotices } from '@/core/vat-correction';
import { journalEntries, journalLines, periodLocks, purchaseDocuments } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { openAmounts } from './purchases';
import { type CorrectionGroup, type OpenCorrectionGroup, correctionEntrySchema, loadJoinedCents, openCorrectionGroupSchema } from './vat-corrections';
import { loadFiledSupplement, supplementFiguresSchema } from './vat-supplement';

/**
 * What the user can do with the open corrections on a quarter, for the page Periodes and get_vat_quarter: per booking
 * once the term has passed (O37), and before the choice at closing (O34, O36). Only texts and figures: what the app
 * takes is decided in vat-corrections.ts.
 */

export const quarterCorrectionsSchema = openCorrectionGroupSchema.extend({
  entries: z.array(
    correctionEntrySchema.extend({
      afterTerm: z.string().nullable().describe('Gevuld als termNotice dat is: wat er met deze boeking kan als de btw niet meer kan worden aangegeven. Dat verschilt per soort boeking. Null bij een correctie die al is tegengeboekt.'),
    }),
  ),
});
export type QuarterCorrections = z.infer<typeof quarterCorrectionsSchema>;

export const waitingCorrectionsSchema = quarterCorrectionsSchema.extend({
  choiceNeeded: z.boolean().describe('Bij het afsluiten kiest de gebruiker of deze correcties meegaan.'),
  joinedEarlierCents: z.number().int().describe('De btw per saldo van correcties op dit kwartaal die al meegingen in een eerdere, afgesloten aangifte, in centen. Zonder correcties die daarna zijn tegengeboekt. Positief is te betalen. Telt niet mee voor verdict.'),
  filedBefore: supplementFiguresSchema.shape.filedBefore,
  choiceNotices: z.array(z.string()).describe('Wat de gebruiker moet weten voordat die kiest: wat er al eerder meeging, en of er over dit kwartaal al een suppletie is ingediend. Geef elke zin door. Leeg als er niets te melden of te kiezen is.'),
});
export type WaitingCorrections = z.infer<typeof waitingCorrectionsSchema>;

type Entry = CorrectionGroup['entries'][number];

/**
 * The day of the oldest payment from the bank on each of these purchase documents that is not undone. A payment of any other
 * kind can be undone with a later date, so a closed year does not stop that.
 */
async function bankPaymentsOf(tx: Tx, administrationId: string, purchaseIds: readonly string[]): Promise<Map<string, string>> {
  if (purchaseIds.length === 0) return new Map();
  const reversal = alias(journalEntries, 'reversal');
  const rows = await tx
    .select({ id: journalLines.purchaseDocumentId, first: min(journalEntries.date) })
    .from(journalLines)
    .innerJoin(journalEntries, and(eq(journalEntries.administrationId, journalLines.administrationId), eq(journalEntries.id, journalLines.entryId)))
    .leftJoin(reversal, and(eq(reversal.administrationId, journalEntries.administrationId), eq(reversal.reversesEntryId, journalEntries.id)))
    .where(and(eq(journalLines.administrationId, administrationId), inArray(journalLines.purchaseDocumentId, [...purchaseIds]), eq(journalEntries.sourceType, 'bank_transaction'), isNull(journalEntries.reversesEntryId), isNull(reversal.id)))
    .groupBy(journalLines.purchaseDocumentId);
  return new Map(rows.map((r) => [r.id!, r.first!]));
}

/** What each of these corrections was booked with. Without the ones that were reversed, and their reversals: together they change nothing. */
async function sourcesOf(tx: Tx, administrationId: string, entries: readonly Entry[]): Promise<Map<string, CorrectionSource>> {
  const rows = await tx
    .select({ id: journalEntries.id, reverses: journalEntries.reversesEntryId })
    .from(journalEntries)
    .where(and(eq(journalEntries.administrationId, administrationId), inArray(journalEntries.id, entries.map((e) => e.journalEntryId))));
  const ids = new Set(rows.map((r) => r.id));
  const reverses = new Map(rows.map((r) => [r.id, r.reverses]));
  const undone = new Set(rows.flatMap((r) => (r.reverses !== null && ids.has(r.reverses) ? [r.id, r.reverses] : [])));

  const purchaseIds = entries.flatMap((e) => e.purchaseDocumentId ?? []);
  const open = await openAmounts(tx, administrationId, purchaseIds);
  const totals = purchaseIds.length === 0 ? [] : await tx.select({ id: purchaseDocuments.id, totalCents: purchaseDocuments.totalCents }).from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, administrationId), inArray(purchaseDocuments.id, purchaseIds)));
  const closedYears = await tx
    .select({ end: periodLocks.endDate })
    .from(periodLocks)
    .where(and(eq(periodLocks.administrationId, administrationId), eq(periodLocks.kind, 'full'), isNull(periodLocks.releasedAt)))
    .orderBy(asc(periodLocks.endDate));

  const yearEnds = closedYears.map((y) => y.end);
  const paidOn = yearEnds.length === 0 ? new Map<string, string>() : await bankPaymentsOf(tx, administrationId, purchaseIds);

  const sourceOf = (e: Entry): CorrectionSource => {
    if (reverses.get(e.journalEntryId)) return { kind: 'reversal' };
    if (e.sourceType === 'sales_invoice') return { kind: 'sales' };
    // The same comparison as reversePurchaseDocument, which refuses a paid document.
    if (e.sourceType === 'purchase_document') {
      const paid = (open.get(e.purchaseDocumentId!) ?? 0) !== totals.find((t) => t.id === e.purchaseDocumentId)?.totalCents;
      const first = paidOn.get(e.purchaseDocumentId!);
      return { kind: 'purchase', paid, closedYears: first ? closedYearsFrom(first, yearEnds) : [] };
    }
    if (e.sourceType === 'bank_transaction') {
      // A closed year also closes what is before it (B75).
      const year = closedYears.find((y) => e.date <= y.end);
      return { kind: 'bank', closedYear: year ? Number(year.end.slice(0, 4)) : null };
    }
    return { kind: 'manual' };
  };
  return new Map(entries.filter((e) => !undone.has(e.journalEntryId)).map((e) => [e.journalEntryId, sourceOf(e)]));
}

export async function withAfterTerm(tx: Tx, administrationId: string, group: OpenCorrectionGroup): Promise<QuarterCorrections> {
  const sources = group.termNotice === null ? null : await sourcesOf(tx, administrationId, group.entries);
  return {
    ...group,
    entries: group.entries.map((e) => {
      const source = sources?.get(e.journalEntryId);
      return { ...e, afterTerm: source ? afterTermText(source) : null };
    }),
  };
}

/** The corrections on an earlier quarter as they wait for the return of the first open one (B251). */
export async function waitingView(tx: Tx, administrationId: string, group: OpenCorrectionGroup): Promise<WaitingCorrections> {
  const choiceNeeded = group.verdict === 'may_join';
  const joinedEarlierCents = await loadJoinedCents(tx, administrationId, group.periodStart);
  const filedBefore = await loadFiledSupplement(tx, administrationId, group.periodStart);
  return {
    ...(await withAfterTerm(tx, administrationId, group)),
    choiceNeeded,
    joinedEarlierCents,
    filedBefore,
    choiceNotices: choiceNeeded ? choiceNotices({ ...group, joinedEarlierCents, filedByObjection: filedBefore?.byObjection ?? false }) : [],
  };
}
