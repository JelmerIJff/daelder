import { quarterOf } from './reports';
import { correctionLimit, quarterName } from './sales-invoice';

/**
 * Reversing a booked purchase or a memoriaal entry (B242). The reversal takes the VAT out of the quarter it is in, so
 * that booking it again with its own date leaves every return as it should be. When that quarter takes no VAT any more,
 * the correction goes into the quarter of the reversal (B21).
 */

export interface ReversibleEntry {
  date: string;
  vatDate: string;
  /**
   * `return`: it has VAT for a return. `accounts`: only lines without a rubric on the VAT accounts, as in a VAT
   * transfer; no return changes, but a closed VAT quarter does not take them either (B38). `none`: no VAT at all.
   */
  vat: 'return' | 'accounts' | 'none';
}

export interface EntryReversal {
  /** The proposed date: that of the booking while its period takes the reversal, otherwise today. */
  date: string;
  /** The VAT date of the booking. Null when that takes no VAT any more, or without VAT for a return: then the date of the reversal counts. */
  vatDate: string | null;
  /** What the user has to know before the reversal: the VAT is corrected in another quarter. */
  notice: string | null;
}

export interface ClosedDates {
  entriesOn: (date: string) => boolean;
  /** Why a date takes no VAT entries any more, or null when it still does. */
  vatOn: (date: string) => string | null;
}

export function entryReversal(booked: ReversibleEntry, closed: ClosedDates, today: string, what: 'stuk' | 'boeking'): EntryReversal {
  const reason = booked.vat === 'return' ? closed.vatOn(booked.vatDate) : null;
  const vatDate = booked.vat === 'return' && reason === null ? booked.vatDate : null;
  // Without a VAT date of its own the reversal has its VAT on its own date, which then has to be open for that too.
  const sameDate = !closed.entriesOn(booked.date) && (booked.vat === 'none' || vatDate !== null || closed.vatOn(booked.date) === null);
  const quarter = quarterName(quarterOf(booked.vatDate));
  return {
    date: sameDate || today < booked.date ? booked.date : today,
    vatDate,
    notice: reason && `De btw van ${what === 'stuk' ? 'dit stuk' : 'deze boeking'} hoort bij ${quarter}, maar ${reason}. De tegenboeking haalt de btw daarom uit het kwartaal waarin je tegenboekt. ${correctionLimit(quarter)}`,
  };
}
