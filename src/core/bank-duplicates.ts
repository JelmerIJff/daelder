import { counterIban } from './bank-statement';
import { type Cents } from './money';
import { closedYearsFrom, yearsText } from './vat-closing';

/**
 * A payment that may be stored twice (B231). The import sees the same payment by its counter account (dedupeKeyMaterial),
 * so a file that gives the IBAN and another one that does not can both store it. Only a hint: two real payments of
 * the same amount on one day exist (B222), so the user decides.
 */

export interface StoredTransaction {
  /** A uuid v7: what was stored later has a higher one. */
  id: string;
  importId: string;
  bankAccountId: string;
  bookingDate: string;
  amountCents: Cents;
  counterpartyIban: string | null;
  booked: boolean;
}

export interface PossibleDuplicate {
  other: StoredTransaction;
  /** Both are booked. One of the two has to be reversed before it can be marked. */
  bookedTwice: boolean;
}

/** The order in which another transaction is the one that counts: a booked one, then the one stored first. */
const countsFirst = (a: StoredTransaction, b: StoredTransaction) => Number(b.booked) - Number(a.booked) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Per transaction the other one it may be a duplicate of. That one is on the same account with the same booking date
 * and amount, comes from another import, and exactly one of the two has a counter IBAN: when both have one, or neither,
 * the import could tell them apart itself. One that is not booked points at a booked one, or at one that was stored
 * earlier. One that is booked only points at a booked one that was stored earlier (B241), so a pair gets one hint.
 * `stored` leaves out what is marked as a duplicate already.
 */
export function possibleDuplicates(stored: readonly StoredTransaction[]): Map<string, PossibleDuplicate> {
  const hasIban = (t: StoredTransaction) => counterIban(t.counterpartyIban) !== '';
  const keyOf = (t: StoredTransaction, iban: boolean) => [t.bankAccountId, t.bookingDate, t.amountCents, iban].join('|');
  // The first one of a key, and the first one after it from another import. For a transaction of any import the best
  // one is among those two, so thousands of equal transactions stay quick.
  const best = new Map<string, StoredTransaction[]>();
  for (const t of [...stored].sort(countsFirst)) {
    const key = keyOf(t, hasIban(t));
    const kept = best.get(key);
    if (!kept) best.set(key, [t]);
    else if (kept.length === 1 && kept[0]!.importId !== t.importId) kept.push(t);
  }
  const out = new Map<string, PossibleDuplicate>();
  for (const t of stored) {
    const other = best.get(keyOf(t, !hasIban(t)))?.find((o) => o.importId !== t.importId);
    if (!other) continue;
    const earlier = other.id < t.id;
    if (t.booked ? other.booked && earlier : other.booked || earlier) out.set(t.id, { other, bookedTwice: t.booked });
  }
  return out;
}

/**
 * What the user reads with a payment that may be booked twice (B241) on a day on which nothing can be reversed: in an
 * imported period or in a closed fiscal year. Null on any other day. `importedThrough` is the last imported day, and
 * `closedYearEnds` has the last day of every closed fiscal year. Every one from the day on is named: they are reopened
 * from the last one back (B75).
 */
export function bookedTwiceNotice(date: string, { importedThrough, closedYearEnds }: { importedThrough: string | null; closedYearEnds: readonly string[] }): string | null {
  const nothing = 'Zijn het twee echte betalingen, dan hoef je niets te doen.';
  if (importedThrough !== null && date <= importedThrough) return `Deze transactie valt in een geïmporteerde periode; daar boekt Daelder niets tegen. ${nothing}`;
  const years = closedYearsFrom(date, closedYearEnds);
  if (years.length === 0) return null;
  return years.length === 1
    ? `Het boekjaar ${years[0]} is afgesloten. Tegenboeken kan pas nadat de eigenaar het jaar heeft heropend. ${nothing}`
    : `De boekjaren ${yearsText(years)} zijn afgesloten. Tegenboeken kan pas nadat de eigenaar ze heeft heropend, het laatste jaar eerst. ${nothing}`;
}
