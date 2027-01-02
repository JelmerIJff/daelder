import { longDate } from './bank-guides';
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
  | { code: 'day_start_unclear'; message: string }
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

// ===== How files connect =====

type FileBalances = Pick<ParsedStatement, 'periodStart' | 'periodEnd' | 'openingBalanceCents' | 'closingBalanceCents'>;

/** The same file again: the same period and the same balances. */
export function sameFile(a: FileBalances, b: FileBalances): boolean {
  return a.periodStart === b.periodStart && a.periodEnd === b.periodEnd && a.openingBalanceCents === b.openingBalanceCents && a.closingBalanceCents === b.closingBalanceCents;
}

/** Whether a file opens in the middle of a day, or on the evening of it, with the balance that another one ends that day with. */
const goesOn = (later: FileBalances, earlier: FileBalances) => later.openingBalanceCents !== null && later.periodStart === earlier.periodEnd && later.openingBalanceCents === earlier.closingBalanceCents;

/** The other files that a file goes on from. A copy of the file is not another one. */
export const endsWhereItOpens = <F extends FileBalances>(file: FileBalances, files: readonly F[]): F[] => files.filter((g) => !sameFile(g, file) && goesOn(file, g));

/** From old to new, with an order of its own for files of the same period, so that the order in which they were read does not matter. */
export function byPeriod(a: FileBalances, b: FileBalances): number {
  if (a.periodStart !== b.periodStart) return a.periodStart < b.periodStart ? -1 : 1;
  if (a.periodEnd !== b.periodEnd) return a.periodEnd < b.periodEnd ? -1 : 1;
  return (a.openingBalanceCents ?? 0) - (b.openingBalanceCents ?? 0) || (a.closingBalanceCents ?? 0) - (b.closingBalanceCents ?? 0);
}

/**
 * The file that starts the first day: one that does not go on from another one. When the balance came back to an earlier
 * value that day, they can all go on from each other. The files do not show then which balance the day opened with, so
 * there is one for each different opening balance, and every check is done from each of them (B281). Neither a later
 * file nor what is stored can choose between them: what is missing in between would stay hidden.
 */
export function possibleStarts<F extends FileBalances>(files: readonly F[]): F[] {
  const day = files.reduce((d, f) => (f.periodStart < d ? f.periodStart : d), files[0]!.periodStart);
  const ofDay = files.filter((f) => f.periodStart === day);
  const start = ofDay.find((f) => endsWhereItOpens(f, files).length === 0);
  if (start) return [start];
  return [...ofDay].sort(byPeriod).filter((f, i, list) => list.findIndex((g) => g.openingBalanceCents === f.openingBalanceCents) === i);
}

/** That the start of the first day cannot be read from the files, and what the user does about it (B281). */
export const dayStartUnclear = (day: string): string =>
  `Alle bestanden van ${longDate(day)} gaan verder waar een ander bestand van die dag eindigt. Met welk saldo de dag begon, is daardoor niet te zien, en ook niet of er op die dag of vlak erna een transactie ontbreekt. ` +
  'Vergelijk het saldo van de dag erna met je bank. Een bestand dat eerder begint, kan het ook duidelijk maken.';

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
 * first day has files that do not fit together. When the first day can start with more than one balance and these give
 * another answer, the answer is that it cannot be read (B281). `others` in the order in which they were read;
 * `storedBetween` adds up what is stored from a day up to another one.
 */
export function connectionWarning(file: FileBalances, others: readonly FileBalances[], storedBetween: (from: string, before: string) => Cents): StatementWarning | null {
  if (file.openingBalanceCents === null) return null;
  const files = [...others, file].filter((f) => f.openingBalanceCents !== null);
  const [outcome, ...more] = possibleStarts(files).map((first) => connectionFrom(first, file, files, storedBetween));
  if (more.every((w) => w?.message === outcome?.message && differenceOf(w) === differenceOf(outcome))) return outcome ?? null;
  return { code: 'day_start_unclear', message: dayStartUnclear(files.reduce((d, f) => (f.periodStart < d ? f.periodStart : d), file.periodStart)) };
}

const differenceOf = (w: StatementWarning | null | undefined): Cents => (w && 'differenceCents' in w ? w.differenceCents : 0);

/** The check of `connectionWarning` with `first` as the file that starts the first day. */
function connectionFrom(first: FileBalances, file: FileBalances, files: readonly FileBalances[], storedBetween: (from: string, before: string) => Cents): StatementWarning | null {
  const ordered = [...files].sort(byPeriod);
  const rest = ordered.filter((f) => f !== file);
  if (rest.length === 0) return null;
  // The oldest of the other files, when this one is not later than the first day itself. Of several that day those
  // that do not go on from another one; each of them has to connect.
  const next = rest.filter((f) => f.periodStart === rest[0]!.periodStart);
  const open = next.filter((f) => endsWhereItOpens(f, files).length === 0);
  const laters = file.periodStart > first.periodStart ? [file] : open.length > 0 ? open : next;
  if (laters[0]!.periodStart === first.periodStart) return null;
  // Files of the first day that start from another balance and do not go on from each other: which of them starts the
  // day cannot be told, so a file that goes on from one of them proves nothing. Then only the stored transactions count.
  const starts = files.filter((f) => f.periodStart === first.periodStart && endsWhereItOpens(f, files).length === 0);
  const onlyStored = new Set(starts.map((f) => f.openingBalanceCents)).size > 1;
  const check = (later: FileBalances): StatementWarning | null => {
    const seen = new Set<FileBalances>();
    const gapBefore = (f: FileBalances): StatementWarning | null => {
      seen.add(f);
      const own = continuityWarning({ earlier: first, storedSumBetweenCents: storedBetween(first.periodStart, f.periodStart), later: f });
      if (!own || onlyStored) return own;
      let gap: StatementWarning | null = null;
      for (const g of endsWhereItOpens(f, ordered)) {
        if (seen.has(g)) continue;
        const before = gapBefore(g);
        if (!before) return null;
        gap ??= before;
      }
      return gap ?? own;
    };
    return gapBefore(later);
  };
  const gaps = laters.flatMap((later) => check(later) ?? []);
  return gaps.sort((a, b) => Math.abs(differenceOf(a)) - Math.abs(differenceOf(b)))[0] ?? null;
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

/** What a file held of one day, whether its transactions were stored or already known (B282). */
export interface HeldDay {
  date: string;
  count: number;
  cents: Cents;
}

/** Per day of a file, oldest first, the number of its transactions and their sum. */
export function heldDays(transactions: readonly Pick<ParsedTransaction, 'bookingDate' | 'amountCents'>[]): HeldDay[] {
  const byDay = new Map<string, Cents[]>();
  for (const t of transactions) {
    const list = byDay.get(t.bookingDate);
    if (list) list.push(t.amountCents);
    else byDay.set(t.bookingDate, [t.amountCents]);
  }
  return [...byDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, amounts]) => ({ date, count: amounts.length, cents: sum(amounts) }));
}

/**
 * Whether an earlier import is of this same file, as far as can be seen: the same period and balances, and per day as
 * many transactions with the same sum. Another part of the day in which all of that is the same cannot be told from a
 * copy. An import from before the days were kept (migration 0054) has only the period and the balances, so without
 * balances every file with its first and last day counts as the same one. That is accepted.
 */
export function readBefore(file: FileBalances & { held: readonly HeldDay[] }, earlier: FileBalances & { held: readonly HeldDay[] | null }): boolean {
  if (!sameFile(file, earlier)) return false;
  const { held } = earlier;
  return held === null || (file.held.length === held.length && file.held.every((d, i) => d.date === held[i]!.date && d.count === held[i]!.count && d.cents === held[i]!.cents));
}

/**
 * A file with the day of each of its transactions. For an earlier import those it held (B282), or, when that was not
 * kept, those it stored itself.
 */
export type FilePart = FileBalances & { days: readonly string[] };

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

type DayRow = Pick<ParsedTransaction, 'amountCents' | 'counterpartyIban' | 'counterpartyName' | 'description'>;

/**
 * Whether the transactions of a day in a file are the first ones that an earlier import stored of it, in the same order:
 * an older export without balances that overlaps, read after the newer one (B282).
 */
export function isStartOfDay(rows: readonly DayRow[], stored: readonly DayRow[]): boolean {
  const same = (a: DayRow, b: DayRow) => a.amountCents === b.amountCents && a.counterpartyIban === b.counterpartyIban && a.counterpartyName === b.counterpartyName && a.description === b.description;
  return rows.length > 0 && rows.length <= stored.length && rows.every((r, i) => same(r, stored[i]!));
}

/**
 * The days of which a file without balances holds a part, as far as the numbers show it (B282): its first and its last
 * day, when more is stored of it than the file has. A file with every stored transaction of the day just overlaps, and
 * the days in between are in the file as a whole. `storedOn` counts what is stored of a day after the import.
 */
export function partDaysWithoutBalance(file: FilePart, storedOn: (day: string) => number): string[] {
  if (file.openingBalanceCents !== null) return [];
  return [...new Set([file.periodStart, file.periodEnd])].filter((day) => storedOn(day) > file.days.filter((d) => d === day).length);
}

/**
 * What was skipped as a duplicate on a shared day may be another payment: two equal payments in two part files count as
 * the same one (B246, B282). `skipped` has the transactions of the file that were already stored, without those that an
 * earlier import of this same file stored. Without a balance in the file the user compares the transactions instead.
 */
export function partDayWarnings(days: readonly string[], skipped: readonly Pick<ParsedTransaction, 'bookingDate' | 'amountCents'>[], withBalance = true): StatementWarning[] {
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
          (withBalance
            ? 'Vergelijk het saldo van die dag met je bank. Ontbreekt er iets, importeer dan een bestand waar die hele dag in staat, of de zip van de bank.'
            : 'Vergelijk de transacties van die dag met die bij je bank. Ontbreekt er iets, importeer dan een bestand waar die hele dag in staat.'),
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
 * IBAN is left out: not every format gives it.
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
