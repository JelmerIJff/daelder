import { formatDateNl } from './sales-invoice';
import { quarterOf, shiftDate } from './vat-closing';
import { type ClosedVatRange, vatClosedOn } from './vat-period';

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
  const otherwise = what === 'closed_supplement' ? 'laat de suppletie dan heropenen en boek de correcties tegen' : 'boek dan tegen wat hier open staat';
  const termNotice =
    `De Belastingdienst neemt correcties aan tot en met vijf jaar na het jaar van het kwartaal. Voor Q${quarter} ${year} was dat ${formatDateNl(last)}, en die dag is voorbij. ` +
    `De Belastingdienst zegt niet duidelijk of een correctie dan nog mee kan in een aangifte of een suppletie. Vraag dat aan de BelastingTelefoon voordat je iets aangeeft. Kan het niet meer, ${otherwise}.`;
  return { correctableThrough: last, termPassed, termNotice: termPassed && what !== 'nothing' ? termNotice : null };
}

/** Where VAT can still go. */
export interface VatCalendar {
  /** Why a date takes no VAT entries any more, or null when it still does. */
  closedOn: (date: string) => string | null;
  /** The VAT date of a correction on the quarter of `date`, booked on `bookingDate`; null when that quarter has no return closed in the app. */
  correctionOn: (date: string, bookingDate: string) => string | null;
}

export function vatCalendar(ranges: readonly ClosedVatRange[]): VatCalendar {
  const returns = ranges.filter((r) => r.isReturn);
  const last = returns.map((r) => r.to).sort().at(-1);
  return {
    closedOn: (date) => vatClosedOn(ranges, date),
    correctionOn: (date, bookingDate) => (last && returns.some((r) => r.from <= date && date <= r.to) ? correctionVatDate(bookingDate, quarterOf(shiftDate(last, 1))) : null),
  };
}
