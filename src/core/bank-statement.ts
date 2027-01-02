import { type Cents, assertCents, formatEuro } from './money';
import { addDays, formatDateNl, isIsoDate } from './sales-invoice';

/**
 * The shape every bank source delivers (PLAN.md 5.5): a statement of one account with balances and
 * transactions. File parsers (CAMT.053, the CSV of ING and bunq) produce it today; a PSD2 connection later produces
 * the same type, so the import service only knows this.
 */

export type BankFormat = 'camt053' | 'ing_csv' | 'bunq_csv';

export interface ParsedTransaction {
  bookingDate: string;
  valueDate: string;
  /** Positive is received, negative is paid. */
  amountCents: Cents;
  counterpartyName: string | null;
  counterpartyIban: string | null;
  description: string | null;
  /** Structured creditor reference (betalingskenmerk). */
  paymentReference: string | null;
  endToEndId: string | null;
  mandateId: string | null;
  /** The bank's own reference for the booking. */
  bankReference: string | null;
  transactionCode: string | null;
  /** Balance after this transaction, when the source gives it (ING CSV). */
  balanceAfterCents: Cents | null;
  /** The source fields, for the audit trail. */
  raw: Record<string, string>;
}

export interface ParsedStatement {
  format: BankFormat;
  accountIban: string;
  currency: 'EUR';
  periodStart: string;
  periodEnd: string;
  /** Balance before the first transaction of the period; null when the source has none. */
  openingBalanceCents: Cents | null;
  closingBalanceCents: Cents | null;
  /** Oldest first. */
  transactions: ParsedTransaction[];
}

/** A file that cannot be read. The message is shown to the user; nothing is imported. */
export class BankFileError extends Error {}

export type StatementWarning =
  | { code: 'balance_mismatch'; message: string; differenceCents: Cents }
  | { code: 'running_balance_gap'; message: string; date: string; differenceCents: Cents }
  | { code: 'continuity_mismatch'; message: string; differenceCents: Cents }
  | { code: 'stored_balance_mismatch'; message: string; differenceCents: Cents }
  | { code: 'part_day_duplicate'; message: string };

// ===== Shared field parsers =====

/** Uppercase without spaces; null for empty. Not checked: banks also send non-IBAN account numbers. */
export function normalizeIban(value: string | null | undefined): string | null {
  const v = (value ?? '').replace(/\s+/g, '').toUpperCase();
  return v === '' ? null : v;
}

/** Collapses whitespace; null for empty. */
export function cleanText(value: string | null | undefined): string | null {
  const v = (value ?? '').replace(/\s+/g, ' ').trim();
  return v === '' ? null : v;
}

/**
 * A bank amount as text into cents, strictly: digits, optionally one decimal separator (`sep`) and
 * one or two decimals, optionally a leading minus. No thousands separators, no floats.
 */
export function bankAmountToCents(text: string, sep: '.' | ',' | '.,', label = 'bedrag'): Cents {
  const t = text.trim();
  const re = sep === '.' ? /^(-?)(\d+)(?:\.(\d{1,2}))?$/ : sep === ',' ? /^(-?)(\d+)(?:,(\d{1,2}))?$/ : /^(-?)(\d+)(?:[.,](\d{1,2}))?$/;
  const m = re.exec(t);
  if (!m) throw new BankFileError(`Ongeldig ${label}: "${t.slice(0, 30)}"`);
  const digits = m[2]!.replace(/^0+(?=\d)/, '');
  if (digits.length > 13) throw new BankFileError(`Ongeldig ${label}: te groot`);
  const value = Number(BigInt(digits) * 100n + BigInt((m[3] ?? '').padEnd(2, '0')));
  assertCents(value);
  const signed = m[1] ? -value : value;
  return signed === 0 ? 0 : signed;
}

export function assertBankDate(value: string | null, label: string): string {
  if (!value || !isIsoDate(value)) throw new BankFileError(`Ongeldige ${label}: "${(value ?? '').slice(0, 20)}"`);
  return value;
}

// ===== Format detection and decoding =====

/** Bytes to text: UTF-8 (BOM removed), or Windows-1252 when the bytes are not valid UTF-8. */
export function decodeBankFile(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder('windows-1252').decode(bytes);
  }
  return text.replace(/^\uFEFF/, '');
}

export function detectBankFormat(text: string): BankFormat {
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 2000);
  if (head.startsWith('<')) return 'camt053';
  const firstLine = head.split(/\r?\n/)[0] ?? '';
  if (/^"(Date|Datum)"[;,]"(Interest Date|Rentedatum)"[;,]/.test(firstLine)) return 'bunq_csv';
  if (/^"?(Date|Datum)"?[;,]/i.test(firstLine)) return 'ing_csv';
  throw new BankFileError('Onbekend bestand: verwacht een CAMT.053-bestand (xml) of een CSV-export van ING of bunq.');
}

// ===== Checks =====

function sum(values: readonly Cents[]): Cents {
  const s = Number(values.reduce((a, v) => a + BigInt(v), 0n));
  assertCents(s);
  return s;
}

/** Internal consistency of a statement: opening plus transactions is closing; running balances follow. */
export function statementWarnings(s: ParsedStatement): StatementWarning[] {
  const out: StatementWarning[] = [];
  let prev: Cents | null = s.openingBalanceCents;
  for (const t of s.transactions) {
    if (t.balanceAfterCents === null) {
      prev = null;
      continue;
    }
    if (prev !== null && prev + t.amountCents !== t.balanceAfterCents) {
      const difference = t.balanceAfterCents - (prev + t.amountCents);
      out.push({ code: 'running_balance_gap', date: t.bookingDate, differenceCents: difference, message: `Het saldo sluit niet aan bij de transactie van ${t.bookingDate}: er ontbreekt een transactie of het bestand is onvolledig.` });
    }
    prev = t.balanceAfterCents;
  }
  if (s.openingBalanceCents !== null && s.closingBalanceCents !== null && out.length === 0) {
    const difference = s.closingBalanceCents - (s.openingBalanceCents + sum(s.transactions.map((t) => t.amountCents)));
    if (difference !== 0) {
      out.push({ code: 'balance_mismatch', differenceCents: difference, message: 'Beginsaldo plus de transacties is niet gelijk aan het eindsaldo: er ontbreekt een transactie of het bestand is onvolledig.' });
    }
  }
  return out;
}

/**
 * Whether two imports of the same account connect: the later opening balance must equal the earlier
 * opening balance plus everything stored between their start dates.
 */
export function continuityWarning(input: {
  earlier: { periodStart: string; openingBalanceCents: Cents | null };
  storedSumBetweenCents: Cents;
  later: { periodStart: string; openingBalanceCents: Cents | null };
}): StatementWarning | null {
  const { earlier, later } = input;
  if (earlier.openingBalanceCents === null || later.openingBalanceCents === null) return null;
  const expected = earlier.openingBalanceCents + input.storedSumBetweenCents;
  const difference = later.openingBalanceCents - expected;
  if (difference === 0) return null;
  return { code: 'continuity_mismatch', differenceCents: difference, message: `Het beginsaldo van ${later.periodStart} sluit niet aan op de transacties die al zijn geïmporteerd: er ontbreken transacties tussen ${earlier.periodStart} en ${later.periodStart}.` };
}

/**
 * Whether a file connects to the other imports of its account: from the oldest file to this one, or from this one to
 * the next when it is the oldest itself. A file that does not fit on the stored transactions before its first day still
 * connects when it goes on where another one ended, in the middle of that day, and that one connects (B277), unless the
 * first day has files that do not fit together. `others` in
 * the order in which they were read; `storedBetween` adds up what is stored from a day up to another one.
 */
export function connectionWarning(file: FileBalances, others: readonly FileBalances[], storedBetween: (from: string, before: string) => Cents): StatementWarning | null {
  if (file.openingBalanceCents === null) return null;
  const files = [...others, file].filter((f) => f.openingBalanceCents !== null);
  const endsWhere = (f: FileBalances) => files.filter((g) => !sameFile(g, f) && goesOn(f, g));
  /** The oldest file; of several with that first day one that does not go on from another. */
  const oldest = (list: readonly FileBalances[]) => {
    const day = list.reduce((d, f) => (f.periodStart < d ? f.periodStart : d), list[0]!.periodStart);
    const ofDay = list.filter((f) => f.periodStart === day);
    return ofDay.find((f) => endsWhere(f).length === 0) ?? ofDay[0]!;
  };
  const first = oldest(files);
  const rest = files.filter((f) => f !== file);
  if (rest.length === 0) return null;
  const later = file.periodStart > first.periodStart ? file : oldest(rest);
  if (later.periodStart === first.periodStart) return null;
  // Files of the first day that start from another balance and do not go on from each other: which of them starts the
  // day cannot be told, so a file that goes on from one of them proves nothing. Then only the stored transactions count.
  const starts = files.filter((f) => f.periodStart === first.periodStart && endsWhere(f).length === 0);
  if (new Set(starts.map((f) => f.openingBalanceCents)).size > 1) {
    return continuityWarning({ earlier: first, storedSumBetweenCents: storedBetween(first.periodStart, later.periodStart), later });
  }
  const seen = new Set<FileBalances>();
  const gapBefore = (f: FileBalances): StatementWarning | null => {
    seen.add(f);
    const own = continuityWarning({ earlier: first, storedSumBetweenCents: storedBetween(first.periodStart, f.periodStart), later: f });
    if (!own) return null;
    let gap: StatementWarning | null = null;
    for (const g of endsWhere(f)) {
      if (seen.has(g)) continue;
      const before = gapBefore(g);
      if (!before) return null;
      gap ??= before;
    }
    return gap ?? own;
  };
  return gapBefore(later);
}

/**
 * The days over which the stored transactions can be checked against a file, and the net amount they
 * must add up to. `partial` are the days of which another import holds a part: the file says nothing about the total
 * of those (B246, B277). A CAMT statement covers whole days (FrDtTm-ToDtTm): its whole period. A CSV may start
 * or end in the middle of a day, so only the days strictly between its first and last day count, from
 * the running balance at the end of the first day to the one at the end of the day before the last.
 */
export function storedCheckWindow(s: ParsedStatement, partial: readonly string[] = []): { from: string; to: string; expectedNetCents: Cents } | null {
  if (s.openingBalanceCents === null || s.closingBalanceCents === null) return null;
  if (s.transactions.every((t) => t.balanceAfterCents === null)) {
    const from = partial.includes(s.periodStart) ? addDays(s.periodStart, 1) : s.periodStart;
    const to = partial.includes(s.periodEnd) ? addDays(s.periodEnd, -1) : s.periodEnd;
    if (from > to) return null;
    const outside = sum(s.transactions.filter((t) => t.bookingDate < from || t.bookingDate > to).map((t) => t.amountCents));
    return { from, to, expectedNetCents: s.closingBalanceCents - s.openingBalanceCents - outside };
  }
  if (s.transactions.some((t) => t.balanceAfterCents === null)) return null;
  const first = s.transactions[0]!.bookingDate;
  const last = s.transactions.at(-1)!.bookingDate;
  const from = addDays(first, 1);
  const to = addDays(last, -1);
  if (from > to) return null;
  const endOfFirst = s.transactions.filter((t) => t.bookingDate === first).at(-1)!.balanceAfterCents!;
  const endBeforeLast = s.transactions.filter((t) => t.bookingDate < last).at(-1)!.balanceAfterCents!;
  return { from, to, expectedNetCents: endBeforeLast - endOfFirst };
}

/**
 * After an import: the transactions now stored in the check window must add up to what the file says.
 * Catches a transaction wrongly taken for a duplicate, or one stored twice because an earlier file
 * described it differently.
 */
export function storedPeriodWarning(input: { window: { from: string; to: string; expectedNetCents: Cents }; storedSumCents: Cents }): StatementWarning | null {
  const { from, to, expectedNetCents } = input.window;
  const difference = input.storedSumCents - expectedNetCents;
  if (difference === 0) return null;
  return { code: 'stored_balance_mismatch', differenceCents: difference, message: `De opgeslagen transacties van ${from} tot en met ${to} tellen niet op tot wat dit bestand zegt: controleer op dubbele of ontbrekende transacties.` };
}

type FileBalances = Pick<ParsedStatement, 'periodStart' | 'periodEnd' | 'openingBalanceCents' | 'closingBalanceCents'>;

/** A file with the days on which it has a transaction; for an earlier import, the days of which it stored one. */
export type FilePart = FileBalances & { days: readonly string[] };

/** The same file again: the same period and the same balances. */
export function sameFile(a: FileBalances, b: FileBalances): boolean {
  return a.periodStart === b.periodStart && a.periodEnd === b.periodEnd && a.openingBalanceCents === b.openingBalanceCents && a.closingBalanceCents === b.closingBalanceCents;
}

/** Whether a file opens in the middle of a day, or on the evening of it, with the balance that another one ends that day with. */
const goesOn = (later: FileBalances, earlier: FileBalances) => later.openingBalanceCents !== null && later.periodStart === earlier.periodEnd && later.openingBalanceCents === earlier.closingBalanceCents;

/**
 * The days of which a file holds at most a part, because another import has the rest: one ends on the day the other
 * starts, its closing balance is the opening balance of the other, and the other import has a transaction on that day
 * (B246, B277). An import without a transaction on the day holds no part of it: its balance is that of the morning or
 * of the evening. Not the same file again. It is no proof: with a balance that comes back to an earlier value of that
 * day the files can overlap after all.
 */
export function partialDays(file: FilePart, others: readonly FilePart[]): string[] {
  const days = others.filter((o) => !sameFile(o, file)).flatMap((o) => [...(goesOn(file, o) ? [file.periodStart] : []), ...(goesOn(o, file) ? [file.periodEnd] : [])].filter((day) => o.days.includes(day)));
  return [...new Set(days)].sort();
}

/** The partial days on which the file has a transaction too: both hold a part, so a payment can be in each of them (B246). */
export function sharedDays(file: FilePart, others: readonly FilePart[]): string[] {
  return partialDays(file, others).filter((day) => file.days.includes(day));
}

/**
 * What was skipped as a duplicate on a shared day may be another payment: two equal payments in two part files count as
 * the same one (B246). `skipped` has the transactions of the file that were already stored, without those that an
 * earlier import of this same file stored.
 */
export function partDayWarnings(days: readonly string[], skipped: readonly Pick<ParsedTransaction, 'bookingDate' | 'amountCents'>[]): StatementWarning[] {
  return days.flatMap((day): StatementWarning[] => {
    const amounts = skipped.filter((t) => t.bookingDate === day).map((t) => t.amountCents);
    if (amounts.length === 0) return [];
    const shown = amounts.slice(0, 4).map((cents) => formatEuro(cents));
    const list = new Intl.ListFormat('nl').format(amounts.length > shown.length ? [...shown, `nog ${amounts.length - shown.length}`] : shown);
    const what =
      amounts.length === 1
        ? `is 1 transactie van ${list} overgeslagen als dubbel, maar het kan ook een andere betaling zijn`
        : `zijn ${amounts.length} transacties overgeslagen als dubbel (${list}), maar het kunnen ook andere betalingen zijn`;
    return [
      {
        code: 'part_day_duplicate',
        message:
          `Dit bestand en een eerder bestand lijken elk een deel van ${formatDateNl(day)} te bevatten. Van die dag ${what} met hetzelfde bedrag en dezelfde tegenrekening. ` +
          'Vergelijk het saldo van die dag met je bank. Ontbreekt er iets, importeer dan een bestand waar die hele dag in staat, of de zip van de bank.',
      },
    ];
  });
}

/**
 * Drops transactions before the import start date (they are in the imported history) and moves the
 * opening balance and period start along, so the remaining statement is consistent on its own. When the
 * file ends before the day in front of the start date, its balance on the start date is unknown: no balances.
 */
export function withoutTransactionsBefore(s: ParsedStatement, startDate: string | null): { statement: ParsedStatement; skipped: number } {
  if (!startDate || s.periodStart >= startDate) return { statement: s, skipped: 0 };
  const skipped = s.transactions.filter((t) => t.bookingDate < startDate);
  const kept = s.transactions.filter((t) => t.bookingDate >= startDate);
  const reachesStart = addDays(s.periodEnd, 1) >= startDate;
  return {
    statement: {
      ...s,
      periodStart: s.periodStart > startDate ? s.periodStart : startDate,
      periodEnd: s.periodEnd > startDate ? s.periodEnd : startDate,
      openingBalanceCents: s.openingBalanceCents === null || !reachesStart ? null : s.openingBalanceCents + sum(skipped.map((t) => t.amountCents)),
      closingBalanceCents: reachesStart ? s.closingBalanceCents : null,
      transactions: kept,
    },
    skipped: skipped.length,
  };
}

// ===== Deduplication (PLAN.md 5.5) =====

const IBAN_SHAPE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

/** The IBAN of the counter account; empty without one, or when it is another kind of account number. */
export function counterIban(value: string | null): string {
  const iban = normalizeIban(value) ?? '';
  return IBAN_SHAPE.test(iban) ? iban : '';
}

/**
 * The material of the dedupe key: account, booking date, signed amount and counter account. Equal in
 * every format of the same transaction; the service stores its hash. A counter account that is not an
 * IBAN is left out: the CSV gives it, CAMT does not.
 */
export function dedupeKeyMaterial(accountIban: string, t: Pick<ParsedTransaction, 'bookingDate' | 'amountCents' | 'counterpartyIban'>): string {
  return [normalizeIban(accountIban) ?? '', t.bookingDate, String(t.amountCents), counterIban(t.counterpartyIban)].join('|');
}

/**
 * Pairs the transactions of a file (`wanted`) with the stored ones that have the same key, by counter
 * account. The same counter account goes first, then one that is missing on either side (CAMT), then any
 * other; each time the first stored one that is left. Returns per wanted one the index of the stored one,
 * or -1. Every index only moves forward, so thousands of equal transactions stay quick.
 */
export function pairWithStored(stored: readonly (string | null)[], wanted: readonly (string | null)[]): number[] {
  const out = wanted.map(() => -1);
  const taken = stored.map(() => false);
  const queue = (indexes: readonly number[]) => {
    let at = 0;
    return () => {
      while (at < indexes.length && taken[indexes[at]!]) at++;
      return indexes[at] ?? -1;
    };
  };
  const byAccount = new Map<string | null, number[]>();
  stored.forEach((account, i) => {
    const list = byAccount.get(account);
    if (list) list.push(i);
    else byAccount.set(account, [i]);
  });
  const same = new Map([...byAccount].map(([account, indexes]) => [account, queue(indexes)]));
  const any = queue(stored.map((_, i) => i));
  const missing = queue(stored.flatMap((account, i) => (account ? [] : [i])));
  for (const next of [(account: string | null) => same.get(account)?.() ?? -1, (account: string | null) => (account ? missing() : any()), () => any()]) {
    wanted.forEach((account, i) => {
      if (out[i] !== -1) return;
      const at = next(account);
      if (at === -1) return;
      out[i] = at;
      taken[at] = true;
    });
  }
  return out;
}

/** The sequence number of each key within one file: 0 for the first occurrence, then 1, 2, ... */
export function assignDedupeSequence(keys: readonly string[]): number[] {
  const seen = new Map<string, number>();
  return keys.map((k) => {
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n;
  });
}
