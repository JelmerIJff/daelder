import { type QuarterBooks, type Range, auditfiles } from './quarter-state';
import { formatDateNl } from './sales-invoice';
import { quarterOf, shiftDate } from './vat-closing';

/**
 * A quarter of which Daelder has only the last part: the first part was imported (B76) or lies before the start of the
 * bookkeeping (B40). Its return here is not the whole return.
 */

export interface OutsideReturn {
  reason: 'imported' | 'before_start';
  /** The last day of the quarter that is not in its return. */
  through: string;
  message: string;
}

/** The first part of a quarter that is not in its return, because Daelder does not have the VAT of those days. */
export function outsideReturn({ start, end }: Range, books: QuarterBooks): OutsideReturn | null {
  const file = auditfiles(books).find((i) => start <= i.to && i.to < end);
  if (file) {
    return {
      reason: 'imported',
      through: file.to,
      message: `De cijfers tot en met ${formatDateNl(file.to)} zitten niet in deze aangifte, want die dagen komen uit de auditfile. Neem ze over uit je vorige pakket en tel ze erbij op voordat je aangifte doet, ook bij een suppletie.`,
    };
  }
  if (books.vatStart === null || books.vatStart <= start || books.vatStart > end) return null;
  const through = shiftDate(books.vatStart, -1);
  return {
    reason: 'before_start',
    through,
    message: `De cijfers tot en met ${formatDateNl(through)} zitten niet in deze aangifte, want je boekhouding in Daelder begint op ${formatDateNl(books.vatStart)}. Had je daarvoor al btw aan te geven, neem die dan over uit je vorige pakket en tel die erbij op voordat je aangifte doet, ook bij een suppletie.`,
  };
}

/** Said before and after the import of an auditfile that stops inside a VAT quarter; null when it does not. */
export function splitQuarterWarning(endDate: string): string | null {
  const q = quarterOf(endDate);
  if (q.end === endDate) return null;
  return `De auditfile loopt tot en met ${formatDateNl(endDate)}, en dat is niet de laatste dag van een btw-kwartaal. De aangifte over kwartaal ${q.quarter} van ${q.year} stel je daarom samen uit twee pakketten: tot en met ${formatDateNl(endDate)} uit je vorige pakket, vanaf ${formatDateNl(shiftDate(endDate, 1))} uit Daelder.`;
}
