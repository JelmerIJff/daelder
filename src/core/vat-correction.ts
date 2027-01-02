import { type Cents, formatEuro, sumCents } from './money';
import { type IcpLine, type IcpList, type IcpRow, type Period, icpList } from './reports';
import { formatDateNl } from './sales-invoice';
import { RUBRICS, type Rubric, rubricBaseWord } from './vat';
import { quarterOf, quarterRange, shiftDate, yearsText } from './vat-closing';
import { type ClosedVatRange, vatClosedOn } from './vat-period';
import { type RubricLine, sumByRubric } from './vat-report';

/**
 * Corrections on a VAT quarter whose return is closed (B250-B253). Pure functions: the services gather the
 * journal lines of the corrections and store the result. The return itself, with or without corrections, and the
 * supplement are in vat-closing.ts.
 */

// ===== Dates =====

/**
 * The VAT date of a correction (B250): always in the first quarter without a return, so that it belongs to the
 * next return and corrections cannot be spread over two quarters.
 */
export function correctionVatDate(bookingDate: string, firstQuarterWithoutReturn: { start: string; end: string }): string {
  const { start, end } = firstQuarterWithoutReturn;
  if (bookingDate < start) return start;
  return bookingDate > end ? end : bookingDate;
}

/** The last day on which the quarter ending on `periodEnd` can be corrected: five years after its year (B250). */
export function correctableThrough(periodEnd: string): string {
  return `${quarterOf(periodEnd).year + 5}-12-31`;
}

/** Whether the quarter ending on `periodEnd` can still be corrected on the day `today`. */
export function isCorrectable(periodEnd: string, today: string): boolean {
  return today <= correctableThrough(periodEnd);
}

/** Why a quarter takes no corrections any more on the day `today`; null while it does (B250). */
export function termPassedText({ year, quarter }: { year: number; quarter: number }, today: string): string | null {
  const { end } = quarterRange(year, quarter);
  return isCorrectable(end, today) ? null : `De btw van Q${quarter} ${year} is niet meer te corrigeren: dat kon tot en met ${formatDateNl(correctableThrough(end))}.`;
}

/** Until when corrections on a quarter are taken, and what to do after that day. */
export interface CorrectionTerm {
  correctableThrough: string;
  /** That day has passed. The app still takes the choice or the supplement, but says what to ask first. */
  termPassed: boolean;
  /** The text for that, the same in every place; null in time, and when there is nothing to declare. */
  termNotice: string | null;
}

/**
 * The term of corrections on the quarter ending on `periodEnd` that are not filed yet (B250). `what`: they are still
 * open, they are in a supplement that is closed but not filed, or no amount of them has to be filed any more.
 */
export function correctionTerm(periodEnd: string, today: string, what: 'open' | 'closed_supplement' | 'nothing' = 'open'): CorrectionTerm {
  const last = correctableThrough(periodEnd);
  const termPassed = !isCorrectable(periodEnd, today);
  const { year, quarter } = quarterOf(periodEnd);
  const otherwise =
    what === 'closed_supplement'
      ? 'laat de suppletie dan heropenen. Op de pagina Periodes staat daarna bij elke correctie wat je ermee doet'
      : 'dan staat op de pagina Periodes bij elke open correctie wat je dan doet';
  const termNotice =
    `De Belastingdienst neemt correcties aan tot en met vijf jaar na het jaar van het kwartaal. Voor Q${quarter} ${year} was dat ${formatDateNl(last)}, en die dag is voorbij. ` +
    `De Belastingdienst zegt niet duidelijk of een correctie dan nog mee kan in een aangifte of een suppletie. Vraag dat aan de BelastingTelefoon voordat je iets aangeeft. Kan het niet meer, ${otherwise}.`;
  return { correctableThrough: last, termPassed, termNotice: termPassed && what !== 'nothing' ? termNotice : null };
}

/** What an open correction was booked with, as far as it decides how it can be undone. */
export type CorrectionSource =
  | { kind: 'manual' }
  /** `closedYears`: the closed fiscal years from that of a payment from the bank on, which can only be undone on its own date (B28). */
  | { kind: 'purchase'; paid: boolean; closedYears?: readonly number[] }
  | { kind: 'sales' }
  /** `closedYear`: the closed fiscal year the booking is in; it is always reversed on its own date (B28). */
  | { kind: 'bank'; closedYear: number | null }
  /** The reversal of an entry that is not open itself: it took VAT back that was declared (B254). */
  | { kind: 'reversal' };

function closedPaymentText(years: readonly number[]): string {
  if (years.length === 0) return '';
  const reopened = years.length === 1 ? 'dat jaar heeft heropend' : `de boekjaren ${yearsText(years)} heeft heropend, het laatste jaar eerst`;
  return `De betaling staat in het afgesloten boekjaar ${years[0]}; maak haar ongedaan nadat de eigenaar ${reopened}. `;
}

/**
 * What can be done with an open correction that cannot be declared any more (O37). Not every booking can be reversed, and
 * a credit note is no correction (B254): it would take VAT out of a return that never had it.
 */
export function afterTermText(source: CorrectionSource): string {
  const lead = 'Kan deze btw niet meer worden aangegeven,';
  switch (source.kind) {
    case 'manual':
      return `${lead} boek deze memoriaalboeking dan tegen. Boek haar daarna opnieuw zonder btw-code, en kies geen kwartaal bij 'Verbetert de btw-aangifte over'.`;
    case 'purchase':
      return source.paid
        ? `${lead} draai dan eerst de betaling van dit stuk terug. ${closedPaymentText(source.closedYears ?? [])}Boek het stuk daarna tegen, kies in het concept dat klaarstaat de code zonder btw en boek het opnieuw.`
        : `${lead} boek dit stuk dan tegen. Kies in het concept dat daarna klaarstaat de code zonder btw en boek het opnieuw.`;
    case 'sales':
      return 'Een verkoopfactuur kun je niet tegenboeken. Een creditfactuur haalt deze btw uit een latere aangifte, terwijl ze nooit is aangegeven. Vraag de BelastingTelefoon wat je moet doen.';
    case 'bank':
      return source.closedYear === null
        ? `${lead} boek deze bankboeking dan tegen en verwerk de transactie opnieuw zonder btw-code.`
        : `${lead} dan moet de eigenaar eerst boekjaar ${source.closedYear} heropenen, en elk later jaar dat ook is afgesloten. Boek deze bankboeking daarna tegen en verwerk de transactie opnieuw zonder btw-code.`;
    case 'reversal':
      return 'Een tegenboeking kun je niet zelf weer tegenboeken. Vraag de BelastingTelefoon wat je moet doen.';
  }
}

/** Where VAT can still go. */
export interface VatCalendar {
  /** Why a date takes no VAT entries any more, or null when it still does. */
  closedOn: (date: string) => string | null;
  /** The VAT date of a correction on the quarter of `date`, booked on `bookingDate`; null when that quarter has no return closed in the app. */
  correctionOn: (date: string, bookingDate: string) => string | null;
}

/** For a list of drafts and for the texts: also what closes a date, and which return comes next. */
export interface DraftCalendar extends VatCalendar {
  /** Whether a return, a closed year or an import has the date. Not for a day that only lies before the start date that was set (B300). */
  lockedOn: (date: string) => boolean;
  /** The first quarter without a return: the one after everything that is closed, imported or before the start. Null when nothing is, and when no return follows any more (B270). */
  nextReturn: { year: number; quarter: number } | null;
}

/**
 * The quarter in which corrections get their VAT date: the first after the last return that is closed in the app (B250).
 * When no return follows any more, its fiscal year can be closed without a return over it (B270); then it is the first
 * quarter after the closed years. The database computes the same (`app.correction_quarter_start`, 0052).
 */
export function correctionQuarter({ lastReturnEnd, vatExemptFrom, yearsClosedThrough }: { lastReturnEnd: string; vatExemptFrom: string | null; yearsClosedThrough: string | null }): ReturnType<typeof quarterOf> {
  const first = quarterOf(shiftDate(lastReturnEnd, 1));
  const inClosedYear = vatExemptFrom !== null && first.start >= vatExemptFrom && yearsClosedThrough !== null && first.start <= yearsClosedThrough;
  return inClosedYear ? quarterOf(shiftDate(yearsClosedThrough, 1)) : first;
}

export function vatCalendar(ranges: readonly ClosedVatRange[], vatExemptFrom: string | null = null): DraftCalendar {
  const lastOf = (of: readonly ClosedVatRange[]) => of.map((r) => r.to).sort().at(-1) ?? null;
  const returns = ranges.filter((r) => r.isReturn);
  const lastReturnEnd = lastOf(returns);
  const yearsClosedThrough = lastOf(ranges.filter((r) => r.isYear));
  const closedThrough = lastOf(ranges);
  const next = closedThrough === null ? null : quarterOf(shiftDate(closedThrough, 1));
  return {
    lockedOn: (date) => vatClosedOn(ranges.filter((r) => !r.isStartOnly), date) !== null,
    nextReturn: next && (vatExemptFrom === null || next.start < vatExemptFrom) ? { year: next.year, quarter: next.quarter } : null,
    closedOn: (date) => vatClosedOn(ranges, date),
    correctionOn: (date, bookingDate) => (lastReturnEnd && returns.some((r) => r.from <= date && date <= r.to) ? correctionVatDate(bookingDate, correctionQuarter({ lastReturnEnd, vatExemptFrom, yearsClosedThrough })) : null),
  };
}

/**
 * The quarter whose return can take corrections along that count from `countsFrom` (B251): the first without a return, or
 * the later one of that day. After a quarter was reopened the first can lie before their VAT date.
 */
export function joiningQuarter(firstWithoutReturn: { start: string }, countsFrom: string): ReturnType<typeof quarterOf> {
  return quarterOf(countsFrom > firstWithoutReturn.start ? countsFrom : firstWithoutReturn.start);
}

/** The last day for the supplement: eight weeks after the first open correction was booked (B252). */
export function supplementDueDate(firstBookedOn: string): string {
  return shiftDate(firstBookedOn, 56);
}

/** The last day to file a supplement without interest: within three months after the year of the quarter (B252). */
export function interestFreeThrough(periodEnd: string): string {
  return `${quarterOf(periodEnd).year + 1}-03-31`;
}

// ===== The limit =====

/** Up to and including this net amount, to pay or to get back, corrections may go along in the next return (B251). */
export const CORRECTION_LIMIT_CENTS: Cents = 100_000;

/**
 * - `nothing_to_declare`: no amount would enter a return, for example only 3b (B253).
 * - `may_join`: may go along in the next return; the user chooses.
 * - `supplement`: above the limit, or no return follows any more (B270): never along in a return.
 */
export type CorrectionVerdict = 'nothing_to_declare' | 'may_join' | 'supplement';

export interface CorrectionBalance {
  /** VAT due minus input VAT, exact: positive is to pay. */
  netVatCents: Cents;
  verdict: CorrectionVerdict;
}

/**
 * What can happen with the corrections on one quarter (B251). `lines` are the journal lines of all corrections
 * that are open on that quarter; lines without a rubric do not count. `returnFollows`: false when the quarter whose
 * return would take them along has no return any more.
 */
export function correctionVerdict(lines: readonly RubricLine[], { returnFollows = true } = {}): CorrectionBalance {
  const { rubrics, totalCents: netVatCents } = sumByRubric(lines);
  if (Math.abs(netVatCents) > CORRECTION_LIMIT_CENTS) return { netVatCents, verdict: 'supplement' };
  const hasAmount = RUBRICS.some((r) => r !== '3b' && (rubrics[r].baseCents !== 0 || rubrics[r].vatCents !== 0));
  return { netVatCents, verdict: !hasAmount ? 'nothing_to_declare' : returnFollows ? 'may_join' : 'supplement' };
}

/** The corrections that are open on one quarter, as the reports show them. */
export interface OpenCorrections extends CorrectionBalance, CorrectionTerm {
  year: number;
  quarter: number;
  /** The number of corrections. */
  count: number;
  /** The quarter whose return can take all of them along; null for `supplement`, and when no return follows any more (B270). */
  joinsQuarter: { year: number; quarter: number } | null;
  /** The last day for a supplement; null for `nothing_to_declare`, and for a `supplement` of up to EUR 1,000 because no return follows: the eight weeks are for larger ones. */
  supplementDueDate: string | null;
}

const quarterText = ({ year, quarter }: { year: number; quarter: number }) => `Q${quarter} ${year}`;

/** For a small correction on a quarter of which a supplement was filed that came to an amount (O36). */
export const filedSupplementText = (q: { year: number; quarter: number }) =>
  `Over ${quarterText(q)} is al een suppletie ingediend. De Belastingdienst zegt dat je een ingediende suppletie wijzigt met een bezwaar, en ook dat een klein bedrag mee mag in de volgende aangifte.`;

/**
 * What to know before choosing whether the corrections on a quarter go along (B251). `joinedEarlierCents` is the net VAT
 * of corrections on that quarter in returns that are closed. The limit does not count it: the tax authority does not say
 * whether it should, so this only says so (O34). `filedByObjection`: a supplement over the quarter was filed and came to
 * an amount (O36).
 */
export function choiceNotices(c: { year: number; quarter: number; netVatCents: Cents; joinedEarlierCents: Cents; filedByObjection: boolean }): string[] {
  const out: string[] = [];
  if (c.joinedEarlierCents !== 0) {
    const together = Math.abs(sumCents([c.joinedEarlierCents, c.netVatCents])) > CORRECTION_LIMIT_CENTS;
    out.push(
      `Op ${quarterText(c)} ging eerder al ${formatEuro(Math.abs(c.joinedEarlierCents))} (${c.joinedEarlierCents > 0 ? 'te betalen' : 'terug'}) mee.` +
        (together ? ' Samen is het meer dan EUR 1.000. De Belastingdienst zegt niet of de grens per correctie of per kwartaal geldt; bij twijfel maak je een suppletie.' : ''),
    );
  }
  if (c.filedByObjection) out.push(filedSupplementText(c));
  return out;
}

/** Whether open corrections still wait for something: not when there is nothing to declare and no return follows that they count as processed in (B253, B270). */
export const correctionsWait = ({ verdict, joinsQuarter }: Pick<OpenCorrections, 'verdict' | 'joinsQuarter'>): boolean => verdict !== 'nothing_to_declare' || joinsQuarter !== null;

/** Why corrections of up to EUR 1,000 take a supplement too: no return follows any more (B270). */
export const supplementOnlyText = (count: number) =>
  `Je doet geen btw-aangifte meer, dus ${count === 1 ? 'deze correctie gaat' : 'deze correcties gaan'} met een suppletie, ook als het om EUR 1.000 of minder gaat.`;

/** What is open on a quarter and what happens to it, in Dutch (B256). */
export function openCorrectionsText(c: OpenCorrections): string {
  const label = (q: { year: number; quarter: number } | null) => (q ? `Q${q.quarter} ${q.year}` : 'het volgende kwartaal');
  const one = c.count === 1;
  const open = `Op ${label(c)} ${one ? 'staat 1 correctie' : `staan ${c.count} correcties`} open`;
  const term = c.termNotice ? ` ${c.termNotice}` : '';
  if (c.verdict === 'nothing_to_declare') {
    const then = c.joinsQuarter ? `Ze ${one ? 'telt' : 'tellen'} als verwerkt zodra je ${label(c.joinsQuarter)} afsluit.` : 'Je hoeft er niets voor aan te geven.';
    return `${open}, maar er verandert geen bedrag in een aangifte. ${then}`;
  }
  const net = c.netVatCents === 0 ? 'geen btw' : `${formatEuro(Math.abs(c.netVatCents))} ${c.netVatCents > 0 ? 'te betalen' : 'terug'}`;
  return `${open}, per saldo ${net}. ${
    c.verdict === 'supplement'
      ? c.supplementDueDate === null
        ? supplementOnlyText(c.count)
        : `Dat is meer dan EUR 1.000, dus er is een suppletie nodig: uiterlijk ${formatDateNl(c.supplementDueDate)}, of eerder als je de fout eerder zag.`
      : `Bij het afsluiten van ${label(c.joinsQuarter)} kies je of die ${one ? 'meegaat' : 'meegaan'} in die aangifte. Je kunt er ook een suppletie van maken.`
  }${term}`;
}

/**
 * What a correction changes in one rubric, in Dutch. `joinedOn`, for a correction that goes along in the return of a
 * later quarter: the day it counts from. Rubric 3b is never in such a return, but on the ICP list of that day (B262).
 */
export function rubricEffectText({ rubric, baseCents, vatCents }: { rubric: Rubric; baseCents: Cents; vatCents: Cents }, joinedOn?: string): string {
  const amounts = [baseCents !== 0 && `${rubricBaseWord(rubric)} ${formatEuro(baseCents)}`, vatCents !== 0 && `btw ${formatEuro(vatCents)}`].filter(Boolean).join(', ');
  if (rubric !== '3b' || joinedOn === undefined) return `${rubric}: ${amounts}`;
  const { year, quarter } = quarterOf(joinedOn);
  return `${rubric}: ${amounts}, niet in deze aangifte maar op de ICP-lijst van Q${quarter} ${year}`;
}

// ===== Rubric 3b and the ICP return =====

/**
 * Rubric 3b of a quarter as it should be, for the letter and the supplement (B253). `filed3bCents` is the exact base
 * in the regular return, not in a supplement: that already has corrections in it. `corrections3b` are the lines of
 * every correction on 3b of the quarter, open or declared; other rubrics do not count.
 */
export function rubric3bOfQuarter(filed3bCents: Cents, corrections3b: readonly RubricLine[]): Cents {
  return sumCents([filed3bCents, sumByRubric(corrections3b).rubrics['3b'].baseCents]);
}

export interface IcpCorrectionLine extends Omit<IcpLine, 'vatDate'> {
  /** The first day of the quarter whose 3b changes. */
  periodStart: string;
}

export interface IcpCorrectionRow extends IcpRow {
  year: number;
  quarter: number;
  periodStart: string;
}

/**
 * The lines for rubric 2a of the ICP return (B253): per corrected quarter and VAT id the amount to add (plus) or
 * take off (minus), grouped like the ICP list itself. What adds up to zero is left out: there is nothing to correct.
 */
export function icpCorrections(lines: readonly IcpCorrectionLine[]): IcpCorrectionRow[] {
  const starts = [...new Set(lines.map((l) => l.periodStart))].sort();
  return starts.flatMap((periodStart) => {
    const { year, quarter, start, end } = quarterOf(periodStart);
    const ofQuarter = lines.filter((l) => l.periodStart === periodStart).map((l) => ({ ...l, vatDate: periodStart }));
    return icpList(ofQuarter, { from: start, to: end })
      .items.filter((i) => i.servicesCents !== 0)
      .map((i) => ({ year, quarter, periodStart, ...i }));
  });
}

export interface IcpReturn extends IcpList {
  /** For rubric 2a: the corrections that count from a day in the period. Not in `items` and the totals. */
  corrections: IcpCorrectionRow[];
}

/** A line for the list of a period; `corrects` is null for an ordinary entry. */
export interface IcpReturnLine extends IcpLine {
  corrects: {
    /** The first day of the quarter whose 3b it changes. */
    periodStart: string;
    /** The day the correction counts from: its VAT date, or for a reversal not before that of the entry it reverses (`app.vat_correction_counts_from`). */
    countsFrom: string;
  } | null;
}

/**
 * The ICP list of a period (B253). A line of a correction is not in the list itself, but apart for rubric 2a, on the list
 * of the day it counts from (B262): the quarter whose return can take it along, so a correction and its reversal are on
 * the same list. Where the correction is declared, and whether the corrected quarter is reopened in the meantime, makes
 * no difference.
 */
export function icpReturn(lines: readonly IcpReturnLine[], period: Period): IcpReturn {
  const inList = lines.filter((l) => l.corrects === null);
  const corrections = lines.flatMap(({ corrects, ...l }) => (corrects && corrects.countsFrom >= period.from && corrects.countsFrom <= period.to ? [{ ...l, periodStart: corrects.periodStart }] : []));
  return { ...icpList(inList, period), corrections: icpCorrections(corrections) };
}
