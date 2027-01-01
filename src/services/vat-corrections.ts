import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { FIRST_ENTRY_YEAR } from '@/core/journal';
import { formatDateNl } from '@/core/sales-invoice';
import { today } from '@/core/today';
import { quarterOf, quarterRange, shiftDate } from '@/core/vat-closing';
import { correctableThrough, correctionVatDate, isCorrectable } from '@/core/vat-correction';
import { vatCorrections, vatReturns } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type Ctx, ServiceError } from './context';
import { closedPeriods } from './direct-payments';

/**
 * Corrections on a VAT quarter whose return is closed (docs/voorstel-suppletie.md, B250-B254): where the VAT of a new
 * booking or a reversal goes, the row that says which quarter it corrects, and what is still open. Closing a quarter is
 * in closing.ts.
 */

// ===== Quarters =====

export type Quarter = ReturnType<typeof quarterOf>;

const quarterFields = { year: z.number().int().min(FIRST_ENTRY_YEAR).max(2999), quarter: z.number().int().min(1).max(4) };
/** A quarter in the input of a use-case. */
export const quarterInput = z.object(quarterFields).strict();
export const quarterSchema = z.object({ year: z.number().int(), quarter: z.number().int() });
export type QuarterRef = z.infer<typeof quarterSchema>;

export const quarterLabel = (q: QuarterRef): string => `Q${q.quarter} ${q.year}`;
export const quarterRef = ({ year, quarter }: QuarterRef): QuarterRef => ({ year, quarter });

/** The return of a quarter that counts: not a supplement, and not reopened. */
const regularReturns = (administrationId: string) => and(eq(vatReturns.administrationId, administrationId), eq(vatReturns.kind, 'return'), isNull(vatReturns.reopenedAt));

/** The quarter that starts after the last closed return; null while no return is closed. */
export async function firstQuarterWithoutReturn(tx: Tx, administrationId: string): Promise<Quarter | null> {
  const [last] = await tx.select({ end: sql<string | null>`max(${vatReturns.periodEnd})::text` }).from(vatReturns).where(regularReturns(administrationId));
  return last?.end ? quarterOf(shiftDate(last.end, 1)) : null;
}

async function hasReturn(tx: Tx, administrationId: string, quarter: Quarter): Promise<boolean> {
  const rows = await tx.select({ id: vatReturns.id }).from(vatReturns).where(and(regularReturns(administrationId), eq(vatReturns.periodStart, quarter.start)));
  return rows.length > 0;
}

function assertInTime(quarter: Quarter): void {
  if (!isCorrectable(quarter.end, today())) {
    throw new ServiceError('validation', termPassedText(quarter));
  }
}

/** Refuses a quarter that has no return closed in the app, or that ended too long ago (B250). */
export async function requireCorrectableQuarter(tx: Tx, administrationId: string, ref: QuarterRef): Promise<Quarter> {
  const quarter = { ...quarterRef(ref), ...quarterRange(ref.year, ref.quarter) };
  if (!(await hasReturn(tx, administrationId, quarter))) {
    throw new ServiceError('validation', `Van ${quarterLabel(quarter)} is in Daelder geen btw-aangifte afgesloten, dus een boeking kan dat kwartaal niet verbeteren.`);
  }
  assertInTime(quarter);
  return quarter;
}

// ===== Booking a correction =====

export interface VatPlacement {
  vatDate: string;
  /** The closed quarter this booking corrects; null for an ordinary booking. */
  corrects: Quarter | null;
  /** The quarter whose rubric 3b changes, when that is another one: only for the reversal of a correction (B253, B254). */
  rubric3bPeriodStart?: string;
}

type BookedLine = { vatRubric?: string | null };
const inReturn = (lines: readonly BookedLine[]) => lines.some((l) => !!l.vatRubric);

const alreadyClosed = (quarter: QuarterRef) => `De btw van ${quarterLabel(quarter)} is al afgesloten`;

/** The refusal that asks the user to confirm a correction: the same for every flow, with the quarter as details. */
function askConfirmation(quarter: QuarterRef, what: string): never {
  throw new ServiceError('validation', `${alreadyClosed(quarter)}. ${what} wordt een correctie op die aangifte. Bevestig dat om te boeken.`, { vatCorrection: quarterRef(quarter) });
}

/** The quarter of a refusal that asks to confirm a correction; null for any other error. */
export function unconfirmedCorrection(e: ServiceError): QuarterRef | null {
  const parsed = z.object({ vatCorrection: quarterSchema }).safeParse(e.details);
  return parsed.success ? parsed.data.vatCorrection : null;
}

async function onQuarter(tx: Tx, administrationId: string, quarter: Quarter, bookingDate: string): Promise<VatPlacement> {
  const first = await firstQuarterWithoutReturn(tx, administrationId);
  if (!first) throw new Error(`${quarterLabel(quarter)} has a return, so there is a quarter after it`);
  return { vatDate: correctionVatDate(bookingDate, first), corrects: quarter };
}

/** The quarter with a closed return that a new booking changes; null without VAT for a return, or without such a return. */
async function changedReturn(tx: Tx, ctx: Ctx, input: { vatDate: string; lines: readonly BookedLine[] }): Promise<Quarter | null> {
  const quarter = quarterOf(input.vatDate);
  return inReturn(input.lines) && (await hasReturn(tx, ctx.administrationId, quarter)) ? quarter : null;
}

/** Whether a booking on `bookingDate` can still correct this quarter: in time, and in an open fiscal year. */
const takesCorrection = async (tx: Tx, ctx: Ctx, quarter: Quarter, bookingDate: string): Promise<boolean> =>
  isCorrectable(quarter.end, today()) && !(await closedPeriods(tx, ctx)).isClosed(bookingDate, false);

/**
 * The quarter for which `placeVat` would ask a confirmation now, so that a draft can say it beforehand (B250). Null when
 * the booking is no correction, and when it would be refused altogether.
 */
export async function expectedCorrection(tx: Tx, ctx: Ctx, input: { vatDate: string; bookingDate: string; lines: readonly BookedLine[] }): Promise<QuarterRef | null> {
  const quarter = await changedReturn(tx, ctx, input);
  return quarter && (await takesCorrection(tx, ctx, quarter, input.bookingDate)) ? quarterRef(quarter) : null;
}

/**
 * Where the VAT of a new booking goes (B250). `vatDate` is the VAT date by the ordinary rules of the flow. When the
 * return of that quarter is closed in the app, the booking is a correction on it and takes a VAT date in the first
 * quarter without a return; the user has to confirm that with `vatCorrection`. The refusal without it has
 * `{ vatCorrection: { year, quarter } }` as details. Everything else is as computed, also a date in a period that was
 * closed elsewhere. `inClosedYear` is what to do when the booking date lies in a closed fiscal year; without it the
 * advice is a manual entry.
 *
 * Call it with the period guard held, and give the result to `recordVatCorrection` after booking.
 */
export async function placeVat(tx: Tx, ctx: Ctx, input: { vatDate: string; bookingDate: string; lines: readonly BookedLine[]; vatCorrection?: boolean; inClosedYear?: string }): Promise<VatPlacement> {
  const quarter = await changedReturn(tx, ctx, input);
  if (!quarter) {
    if (input.vatCorrection) {
      throw new ServiceError(
        'validation',
        inReturn(input.lines)
          ? `De btw van deze boeking hoort bij ${quarterLabel(quarterOf(input.vatDate))}. Daarvan is in Daelder geen btw-aangifte afgesloten, dus dit is geen correctie. Boek zonder die bevestiging.`
          : 'Deze boeking heeft geen btw voor de aangifte, dus dit is geen correctie. Boek zonder die bevestiging.',
      );
    }
    return { vatDate: input.vatDate, corrects: null };
  }
  assertInTime(quarter);
  // Confirming would not help: a closed fiscal year takes no entry at all.
  await refuseClosedYear(tx, ctx, quarter, input.bookingDate, input.inClosedYear);
  if (!input.vatCorrection) askConfirmation(quarter, 'Deze boeking');
  return onQuarter(tx, ctx.administrationId, quarter, input.bookingDate);
}

async function refuseClosedYear(tx: Tx, ctx: Ctx, quarter: Quarter, bookingDate: string, advice?: string): Promise<void> {
  if (!(await closedPeriods(tx, ctx)).isClosed(bookingDate, false)) return;
  const instead = advice ?? `Maak een memoriaalboeking in een open boekjaar en kies daarbij het kwartaal dat ze verbetert: ${quarterLabel(quarter)}.`;
  throw new ServiceError('validation', `${alreadyClosed(quarter)}, en ${formatDateNl(bookingDate)} ligt in een afgesloten boekjaar. ${instead}`);
}

/** The same for a booking of which the user names the quarter it corrects, like a memoriaal. */
export async function placeVatOnQuarter(tx: Tx, ctx: Ctx, input: { quarter: QuarterRef; bookingDate: string; lines: readonly BookedLine[] }): Promise<VatPlacement> {
  const quarter = await requireCorrectableQuarter(tx, ctx.administrationId, input.quarter);
  if (!inReturn(input.lines)) {
    throw new ServiceError('validation', `Een correctie op de btw van ${quarterLabel(quarter)} heeft minstens één regel met een btw-code voor de aangifte nodig.`);
  }
  return onQuarter(tx, ctx.administrationId, quarter, input.bookingDate);
}

/**
 * Refuses an entry with VAT that names no quarter, on a date in a quarter whose return is closed in the app, and says
 * what to do about it (B250). Nothing for a quarter closed elsewhere, one that cannot be corrected any more or a closed
 * fiscal year: naming the quarter would not help there, and the database refuses the entry.
 */
export async function refuseUnnamedCorrection(tx: Tx, ctx: Ctx, input: { bookingDate: string; lines: readonly BookedLine[] }): Promise<void> {
  const quarter = quarterOf(input.bookingDate);
  if (!(await hasReturn(tx, ctx.administrationId, quarter)) || !(await takesCorrection(tx, ctx, quarter, input.bookingDate))) return;
  const codes = inReturn(input.lines) ? '' : ' en geef de regels een btw-code';
  throw new ServiceError(
    'validation',
    `De btw-periode van deze boeking is afgesloten, met de btw-aangifte over ${quarterLabel(quarter)}. Verbetert de boeking die aangifte, kies dan ${quarterLabel(quarter)} bij 'Verbetert de btw-aangifte over'${codes}. Is het geen correctie, kies dan een datum in een kwartaal waarvan de btw nog open is.`,
  );
}

/** What the reversal of an entry with VAT for a return corrects (B254). */
export interface ReversalTarget {
  quarter: Quarter;
  /** The quarter of its rubric 3b. */
  rubric3bPeriodStart: string;
  /** The entry is itself a correction, and in no return or supplement yet. */
  open: boolean;
  /** False when the quarter was reopened since: it takes no correction until it is closed again. */
  hasReturn: boolean;
}

/**
 * Which quarter the reversal of an entry corrects (B254); null when it is no correction. The entry must have VAT for a
 * return. An ordinary entry: the quarter of its VAT date. A correction that is open or went into a supplement: the
 * quarter it corrects. A correction that went along in the return of a later quarter: that later quarter, but its 3b
 * stays where it was. The database checks the same (0045_reversal_corrects_quarter.sql).
 */
export async function reversalTarget(tx: Tx, administrationId: string, entry: { id: string; vatDate: string }): Promise<ReversalTarget | null> {
  const [correction] = await tx
    .select({ periodStart: vatCorrections.periodStart, rubric3bPeriodStart: vatCorrections.rubric3bPeriodStart, kind: vatReturns.kind, declaredOver: vatReturns.periodStart })
    .from(vatCorrections)
    .leftJoin(vatReturns, and(eq(vatReturns.administrationId, vatCorrections.administrationId), eq(vatReturns.id, vatCorrections.declaredInVatReturnId)))
    .where(and(eq(vatCorrections.administrationId, administrationId), eq(vatCorrections.entryId, entry.id)));
  if (!correction) {
    const quarter = quarterOf(entry.vatDate);
    return (await hasReturn(tx, administrationId, quarter)) ? { quarter, rubric3bPeriodStart: quarter.start, open: false, hasReturn: true } : null;
  }
  const quarter = quarterOf(correction.kind === 'return' ? correction.declaredOver! : correction.periodStart);
  return { quarter, rubric3bPeriodStart: correction.rubric3bPeriodStart ?? quarter.start, open: correction.kind === null, hasReturn: await hasReturn(tx, administrationId, quarter) };
}

/** The refusal of a quarter that ended too long ago (B250). */
const termPassedText = (quarter: Quarter) => `De btw van ${quarterLabel(quarter)} is niet meer te corrigeren: dat kon tot en met ${formatDateNl(correctableThrough(quarter.end))}.`;

/**
 * Whether the reversal is refused because its quarter ended too long ago (B250). Together with a correction that is still
 * open nothing changes in a return, so that has no time limit.
 */
export const reversalTermPassed = (target: ReversalTarget): boolean => target.hasReturn && !target.open && !isCorrectable(target.quarter.end, today());

/** Why such an entry cannot be reversed any more, and what is still possible: the same before and in the refusal. */
export const reversalTermPassedText = (quarter: Quarter) =>
  `${termPassedText(quarter)} De tegenboeking zou zo'n correctie zijn, dus tegenboeken kan niet meer. Klopt de boeking niet, herstel dan de kosten of de omzet met een memoriaalboeking zonder btw-code in een open periode. De btw blijft zoals ze is aangegeven.`;

/** Why the reversal of a correction has to wait. */
export const reopenedQuarterText = (quarter: QuarterRef) => `Deze boeking is een correctie op ${quarterLabel(quarter)}, en dat kwartaal is heropend. Sluit het eerst weer af; daarna kun je tegenboeken.`;

/**
 * Where the VAT of a reversal goes. `vatDate` is the VAT date when it is no correction; `hasVat` says whether the entry
 * has VAT for a return. For a correction it asks for `vatCorrection` like `placeVat`. `fixedDate`: the flow cannot move
 * the reversal out of a closed fiscal year, so the advice is a manual entry.
 */
export async function placeReversal(
  tx: Tx,
  ctx: Ctx,
  input: { original: { id: string; vatDate: string }; hasVat: boolean; vatDate: string; bookingDate: string; vatCorrection?: boolean; fixedDate?: boolean },
): Promise<VatPlacement> {
  const target = input.hasVat ? await reversalTarget(tx, ctx.administrationId, input.original) : null;
  if (!target) {
    if (input.vatCorrection) throw new ServiceError('validation', 'Deze tegenboeking verandert geen btw-aangifte die in Daelder is afgesloten, dus ze is geen correctie. Boek tegen zonder die bevestiging.');
    return { vatDate: input.vatDate, corrects: null };
  }
  if (!target.hasReturn) throw new ServiceError('validation', reopenedQuarterText(target.quarter));
  if (reversalTermPassed(target)) throw new ServiceError('validation', reversalTermPassedText(target.quarter));
  await refuseClosedYear(tx, ctx, target.quarter, input.bookingDate, input.fixedDate ? undefined : 'Kies voor de tegenboeking een datum in een open boekjaar.');
  if (!input.vatCorrection) askConfirmation(target.quarter, 'Deze tegenboeking');
  return { ...(await onQuarter(tx, ctx.administrationId, target.quarter, input.bookingDate)), rubric3bPeriodStart: target.rubric3bPeriodStart };
}

/** Stores which quarter a new entry corrects, in the transaction that made the entry; nothing for an ordinary booking. */
export async function recordVatCorrection(tx: Tx, ctx: Ctx, input: { entryId: string; placement: VatPlacement; lines: readonly BookedLine[] }): Promise<void> {
  const { corrects, rubric3bPeriodStart } = input.placement;
  if (!corrects) return;
  const has3b = input.lines.some((l) => l.vatRubric === '3b');
  await tx.insert(vatCorrections).values({
    administrationId: ctx.administrationId,
    entryId: input.entryId,
    periodStart: corrects.start,
    rubric3bPeriodStart: has3b ? (rubric3bPeriodStart ?? corrects.start) : null,
  });
}

/** The quarter an entry corrects; null for an ordinary entry. */
export async function correctedQuarterOf(tx: Tx, administrationId: string, entryId: string | null): Promise<QuarterRef | null> {
  if (!entryId) return null;
  const [row] = await tx.select({ start: vatCorrections.periodStart }).from(vatCorrections).where(and(eq(vatCorrections.administrationId, administrationId), eq(vatCorrections.entryId, entryId)));
  return row ? quarterRef(quarterOf(row.start)) : null;
}

/**
 * Whether this reversal undid a correction before it was in a return or supplement: both are corrections on the same
 * quarter that were declared together, or not yet. `reopened`: that quarter has no return now. Null when it did not.
 */
export async function undoneCorrection(tx: Tx, administrationId: string, entryId: string, reversalId: string): Promise<{ reopened: boolean } | null> {
  const rows = await tx
    .select({ start: vatCorrections.periodStart, declaredIn: vatCorrections.declaredInVatReturnId })
    .from(vatCorrections)
    .where(and(eq(vatCorrections.administrationId, administrationId), inArray(vatCorrections.entryId, [entryId, reversalId])));
  const [a, b] = rows;
  if (!a || !b || a.start !== b.start || a.declaredIn !== b.declaredIn) return null;
  return { reopened: !(await hasReturn(tx, administrationId, quarterOf(a.start))) };
}
