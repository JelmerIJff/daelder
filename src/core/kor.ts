import { FIRST_ENTRY_YEAR } from './journal';
import { isIsoDate } from './sales-invoice';
import { type VatSetting } from './vat-period';

/** The small businesses scheme (KOR) as an answer on the first setup (B273): which days it can apply from, and what the answer stores. */

/** What an invoice in Dutch says while the scheme applies, with the setting for it on (B274). The other languages are in `invoiceLabels`. */
export const KOR_INVOICE_NOTE = 'Op deze factuur is de vrijstelling van de kleineondernemersregeling van toepassing (artikel 25 Wet OB).';

/** Quarters counted from the year 0, so that the next one is always one more. */
const quarterIndex = (date: string) => Number(date.slice(0, 4)) * 4 + Math.ceil(Number(date.slice(5, 7)) / 3) - 1;
const quarterStart = (index: number) => `${Math.floor(index / 4)}-${String((index % 4) * 3 + 1).padStart(2, '0')}-01`;

/**
 * The days after the start of the books from which the scheme can apply, for the setup to choose from: every first day of
 * a quarter, up to and including the fourth after the start or today, whichever is later. Without a start date, or with one
 * that is no date yet, they begin in the year before the quarter of today.
 */
export function korDayChoices(bookkeepingStartDate: string | null, today: string): string[] {
  const start = bookkeepingStartDate !== null && isIsoDate(bookkeepingStartDate) ? bookkeepingStartDate : null;
  const base = start === null ? quarterIndex(today) - 4 : quarterIndex(start);
  // Nothing is booked before FIRST_ENTRY_YEAR.
  const first = Math.max(base + 1, FIRST_ENTRY_YEAR * 4);
  const last = Math.max(base, quarterIndex(today)) + 4;
  return Array.from({ length: Math.max(last - first + 1, 0) }, (_, i) => quarterStart(first + i)).filter(isIsoDate);
}

/**
 * The setting for the scheme. From the start of the books (`korFrom` null, or a day on or before the start) nothing in
 * them has VAT, so there are no returns at all (B82). From a later day there are returns per quarter until then (B270).
 */
export function vatSettingWithKor(korFrom: string | null, bookkeepingStartDate: string | null): VatSetting {
  const fromStart = korFrom === null || (bookkeepingStartDate !== null && korFrom <= bookkeepingStartDate);
  return fromStart ? { vatPeriod: 'none', vatExemptFrom: null } : { vatPeriod: 'quarter', vatExemptFrom: korFrom };
}
