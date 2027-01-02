import { allocatePayment, creditItem } from './bank-booking';
import { type Cents, formatEuro } from './money';

/** Choosing yourself which open invoices and receipts a bank transaction pays, in both directions. */

/** As many paid documents as one search gives (B284). */
export const MAX_PAID_FOUND = 20;
/** A shorter search would find nearly everything. */
export const MIN_PAID_SEARCH = 2;

const plain = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Whether every word of the search is in the number, the name or the open amount. The sign of the amount does not count. */
export function matchesOpenItem(item: { number: string | null; contactName: string | null; openCents: Cents }, search: string): boolean {
  const text = plain(`${item.number ?? ''} ${item.contactName ?? ''}`);
  const amount = formatEuro(Math.abs(item.openCents)).slice(4).replaceAll('.', '');
  return plain(search)
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => {
      if (text.includes(word)) return true;
      const typed = word.replace(/^-/, '').replace(/\.(\d{1,2})$/, ',$1').replaceAll('.', '');
      return typed !== '' && amount.startsWith(typed);
    });
}

export interface PickOutcome {
  /** `less` and `more`: than the open amount of what was picked. `wrong_direction` cannot be booked, nor can `nothing_open`: a paid document that gets no part of it. */
  status: 'none' | 'exact' | 'less' | 'more' | 'wrong_direction' | 'nothing_open';
  totalCents: Cents;
  /** The transaction minus the total. */
  differenceCents: Cents;
  /** What stays open of each item when the difference is not written off. */
  staysOpen: Record<string, Cents>;
}

/** What the picked items come to against a transaction, by the rules of `allocatePayment`. Amounts in the direction of the bank. */
export function pickOutcome(amountCents: Cents, picked: readonly { id: string; openCents: Cents; totalCents: Cents; date: string; number: string | null }[]): PickOutcome {
  const items = picked.map(({ id, openCents, totalCents, date, number }) => ({ key: id, openCents, totalCents, date, number }));
  const totalCents = picked.reduce((sum, i) => sum + i.openCents, 0);
  const outcome = { totalCents, differenceCents: amountCents - totalCents, staysOpen: {} };
  if (picked.length === 0) return { status: 'none', ...outcome };
  const keeper = creditItem(amountCents, items);
  if (!keeper && Math.sign(totalCents) !== Math.sign(amountCents)) return { status: 'wrong_direction', ...outcome };
  if (items.some((i) => i.openCents === 0 && i !== keeper)) return { status: 'nothing_open', ...outcome };
  if (totalCents === amountCents) return { status: 'exact', ...outcome };
  if (keeper || Math.abs(amountCents) > Math.abs(totalCents)) return { status: 'more', ...outcome };
  const settled = new Map(allocatePayment(amountCents, items, 'leave_open').allocations.map((a) => [a.key, a.amountCents]));
  const left = picked.map((i) => [i.id, i.openCents - (settled.get(i.id) ?? 0)] as const).filter(([, cents]) => cents !== 0);
  return { status: 'less', ...outcome, staysOpen: Object.fromEntries(left) };
}
