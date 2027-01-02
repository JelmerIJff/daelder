import { longDate } from './bank-guides';
import { type StatementWarning, byPeriod, connectionWarning, dayStartUnclear, endsWhereItOpens, possibleStarts } from './bank-statement';
import { type Cents } from './money';
import { quarterOf, quarterPeriod } from './reports';
import { addDays } from './sales-invoice';

/**
 * The round in which a user brings the bank up to date by hand (PLAN.md fase 23): until which day it is, whether the
 * balances of all files connect, and when it is time for the next round.
 */

/** What is kept of an imported file. */
export interface RoundImport {
  periodStart: string;
  periodEnd: string;
  openingBalanceCents: Cents | null;
  closingBalanceCents: Cents | null;
}

export interface ImportedDays {
  periodEnd: string;
  /** The day the file was imported: that day was not over, whatever the file says. */
  importedOn?: string;
  /** Everything in it was from before the start of the bookkeeping: `periodEnd` is then the start date itself. */
  onlyBefore?: boolean;
}

function lastWholeDay({ periodEnd, importedOn, onlyBefore }: ImportedDays): string {
  const end = onlyBefore ? addDays(periodEnd, -1) : periodEnd;
  return importedOn !== undefined && end >= importedOn ? addDays(importedOn, -1) : end;
}

/** The last whole day of the files, or the day the user confirmed when that is later (B219). */
export function updatedThrough(imports: readonly ImportedDays[], confirmedThrough: string | null): string | null {
  return imports.map(lastWholeDay).reduce<string | null>((d, end) => (d === null || end > d ? end : d), confirmedThrough);
}

export type BalanceCheck =
  /** The balance is null when the first day can start with more than one (B281). */
  | { status: 'ok'; date: string; balanceCents: Cents | null }
  /** `from` and `to`: the period to download again. The difference is what the bank has more than Daelder. */
  | { status: 'mismatch'; from: string; to: string; differenceCents: Cents }
  /** The files of `date`, the first day, all go on from each other: whether something is missing cannot be read from them (B281). */
  | { status: 'unclear'; date: string }
  | { status: 'unknown' };

type DayTotals = readonly { date: string; cents: Cents }[];

interface Walk {
  check: BalanceCheck;
  /** The first day of the oldest file. */
  firstDay: string;
  /** The last day up to which the stored transactions are proven by a balance of a file. */
  connectedThrough: string;
  /** The balance at the end of a day, from the oldest file and the stored transactions. */
  balanceAt: (date: string) => Cents;
}

/** A file of which both balances are known. */
type BalancedFile = RoundImport & { openingBalanceCents: Cents; closingBalanceCents: Cents };

const isBalanced = (i: RoundImport): i is BalancedFile => i.openingBalanceCents !== null && i.closingBalanceCents !== null;

/**
 * Whether the balance at the end of a day is certain when no later file confirms it: each file that ends on that day closes
 * with what is stored, or another file of that day goes on from it. A payment of the day can be missing otherwise (B246).
 */
const dayIsCertain = (files: readonly RoundImport[], day: string, storedCents: Cents): boolean =>
  files.every((f) => f.periodEnd !== day || f.closingBalanceCents === null || f.closingBalanceCents === storedCents || files.some((g) => endsWhereItOpens(g, [f]).length > 0));

/**
 * Goes through the files from old to new (see `checkBalance`), once for each file that may start the first day. Empty
 * without a file with balances.
 */
function walks(imports: readonly RoundImport[], days: DayTotals): Walk[] {
  const files = imports.filter(isBalanced);
  if (files.length === 0) return [];
  // The shortest first, and of the same period the one that was read first.
  const read = [...files].sort((a, b) => byPeriod({ ...a, openingBalanceCents: 0, closingBalanceCents: 0 }, { ...b, openingBalanceCents: 0, closingBalanceCents: 0 }));
  files.sort(byPeriod);
  return possibleStarts(read).map((first) => walkFrom(first, files, days));
}

/** `files` from old to new, and `first` the one that starts the first day. */
function walkFrom(first: BalancedFile, files: readonly BalancedFile[], days: DayTotals): Walk {
  /** Opens in the middle of its first day, where another statement of that day ends. One of the same period that opens the same does not vouch for it. */
  const goesOn = (f: BalancedFile) => endsWhereItOpens(f, files).some((g) => g.periodStart !== f.periodStart || g.periodEnd !== f.periodEnd || g.openingBalanceCents !== f.openingBalanceCents);

  // The balance before the first day, and after each day with transactions since.
  const dates: string[] = [];
  const balances: Cents[] = [first.openingBalanceCents];
  for (const d of [...days].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
    if (d.date < first.periodStart) continue;
    dates.push(d.date);
    balances.push(balances.at(-1)! + d.cents);
  }
  /** What the balance is by the stored transactions before `date`. */
  const before = (date: string): Cents => {
    let [low, high] = [0, dates.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (dates[middle]! < date) low = middle + 1;
      else high = middle;
    }
    return balances[low]!;
  };

  // Files of the same last day: one of them may have been downloaded before the day was over. When none of them ends
  // with what is stored, the last one counts: the one that started last, that no other one goes on from, or that the
  // next file goes on from. Of those that are left the one that is nearest.
  const shortAt = (end: string, next?: BalancedFile) => {
    const stored = before(addDays(end, 1));
    const ending = files.filter((f) => f.periodEnd === end);
    if (ending.some((f) => f.closingBalanceCents === stored)) return 0;
    const narrow = (list: BalancedFile[], keep: (f: BalancedFile) => boolean) => (list.some(keep) ? list.filter(keep) : list);
    let last = ending.filter((f) => f.periodStart === ending.at(-1)!.periodStart);
    last = narrow(last, (f) => !ending.some((g) => endsWhereItOpens(g, [f]).length > 0));
    last = narrow(last, (f) => f.closingBalanceCents === next?.openingBalanceCents);
    return last.map((f) => f.closingBalanceCents - stored).sort((a, b) => Math.abs(a) - Math.abs(b) || a - b)[0]!;
  };

  const done = (check: BalanceCheck, connectedThrough: string): Walk => ({ check, firstDay: first.periodStart, connectedThrough, balanceAt: (date) => before(addDays(date, 1)) });

  let known = first;
  // The last day up to which a balance of a file was equal to the stored transactions. A file that goes on is let
  // through without that, so the first day of the file that is `known` is not enough: what is wrong can be before it.
  let proven = addDays(first.periodStart, -1);
  for (const f of files) {
    const difference = f.openingBalanceCents - before(f.periodStart);
    if (difference !== 0 && !goesOn(f)) {
      const short = f.periodStart > known.periodEnd ? shortAt(known.periodEnd, f) : 0;
      if (short !== 0) return done({ status: 'mismatch', from: addDays(proven, 1), to: known.periodEnd, differenceCents: short }, proven);
      // Missing in between, or, when this file starts inside an earlier one, before this file in that one.
      const between = f.periodStart > known.periodEnd;
      return done(
        { status: 'mismatch', from: between ? known.periodEnd : addDays(proven, 1), to: between ? addDays(f.periodStart, -1) : f.periodStart, differenceCents: difference },
        between && dayIsCertain(files, known.periodEnd, before(addDays(known.periodEnd, 1))) ? known.periodEnd : proven,
      );
    }
    if (difference === 0 && addDays(f.periodStart, -1) > proven) proven = addDays(f.periodStart, -1);
    if (f.periodEnd >= known.periodEnd) known = f;
  }
  const short = shortAt(known.periodEnd);
  if (short !== 0) return done({ status: 'mismatch', from: addDays(proven, 1), to: known.periodEnd, differenceCents: short }, proven);
  return done({ status: 'ok', date: known.periodEnd, balanceCents: before(addDays(known.periodEnd, 1)) }, known.periodEnd);
}

/**
 * Whether everything that is stored connects with the balances of all files (B220): the opening balance of the
 * oldest file plus the stored transactions must give the opening balance of every later file, and the closing
 * balance of the last one. Of several statements of one day, one may also open where another one ends. The first
 * file that does not fit shows where something is missing. When the first day can start with more than one balance, the
 * outcome is that of every start, or `unclear` when they differ (B281). `days` has the total of the stored transactions per day.
 */
export function checkBalance(imports: readonly RoundImport[], days: DayTotals): BalanceCheck {
  const [walk, ...more] = walks(imports, days);
  if (!walk) return { status: 'unknown' };
  if (more.length === 0) return walk.check;
  // Every start gives another balance, so that is not known even when they all connect.
  const outcome = ({ check }: Walk): BalanceCheck => (check.status === 'ok' ? { ...check, balanceCents: null } : check);
  const same = more.every((w) => JSON.stringify(outcome(w)) === JSON.stringify(outcome(walk)));
  return same ? outcome(walk) : { status: 'unclear', date: walk.firstDay };
}

/**
 * The warning about how a file that is being imported connects to the others of its account, which were read before it.
 * It says that the first day is unclear whenever the round does (B281), also for a file of that day itself.
 */
export function importConnection(file: RoundImport, others: readonly RoundImport[], days: DayTotals): StatementWarning | null {
  const warning = connectionWarning(file, others, (from, before) => days.reduce((sum, d) => (d.date >= from && d.date < before ? sum + d.cents : sum), 0));
  if (warning || file.openingBalanceCents === null) return warning;
  const check = checkBalance([...others, file], days);
  return check.status === 'unclear' ? { code: 'day_start_unclear', message: dayStartUnclear(check.date) } : null;
}

/** Only with one possible start: each start gives another balance. */
const onlyWalk = (imports: readonly RoundImport[], days: DayTotals): Walk | null => {
  const all = walks(imports, days);
  return all.length === 1 ? all[0]! : null;
};

const balanceOn = (w: Walk | null, date: string, through = w?.connectedThrough): Cents | null => (w && through && date >= addDays(w.firstDay, -1) && date <= through ? w.balanceAt(date) : null);

/**
 * Whether the last closing balance still counts on the days after the files, up to and including the day that the user
 * confirmed (B219): every file connects, the last one has a balance, nothing is stored after it, and the last day itself
 * is certain (B246).
 */
function countsAfterFiles(w: Walk, imports: readonly RoundImport[], days: DayTotals): boolean {
  const last = w.connectedThrough;
  if (w.check.status !== 'ok' || imports.some((i) => i.periodEnd > last) || days.some((d) => d.date > last)) return false;
  return dayIsCertain(imports, last, w.balanceAt(last));
}

/**
 * The day after which the user confirmed that there was nothing more, when a file that is being imported shows that there
 * was: it has a transaction after the last day of the files before it, on a day that was confirmed (B219). Null when the
 * confirmation still stands. `files` are the ones read before, and `dates` the days of the transactions in this file.
 */
export function disprovedConfirmation(files: readonly ImportedDays[], confirmedThrough: string | null, dates: readonly string[]): string | null {
  const last = updatedThrough(files, null);
  return last !== null && confirmedThrough !== null && dates.some((d) => d > last && d <= confirmedThrough) ? last : null;
}

/** What the import says then. */
export const disprovedConfirmationText = (lastDay: string): string =>
  `Je bevestigde eerder dat er na ${longDate(lastDay)} geen transacties meer waren. Dit bestand heeft er wel, dus die bevestiging is vervallen.`;

/**
 * The balance according to the bank at the end of a day (B230). Null when that is not known: no file with a balance,
 * the files do not connect up to that day, they do not show how the first day starts (B281), or the day is not in them. The day before the first file is: it opens with it.
 */
export function bankBalanceOn(imports: readonly RoundImport[], days: DayTotals, date: string): Cents | null {
  return balanceOn(onlyWalk(imports, days), date);
}

export interface LedgerComparison {
  date: string;
  /** Null when it is not known; then there is no difference either. */
  bankCents: Cents | null;
  ledgerCents: Cents;
  /** Stored transactions that are not booked yet: not in the ledger, and no difference. */
  unbookedCents: Cents;
  /** What the bank has more than the ledger and the unbooked transactions together. */
  differenceCents: Cents | null;
  /** Only with a difference: whether it was already there on `firstDay`, or arose after it. */
  since: 'start' | 'later' | null;
  /** The first day that can be compared: that of the oldest file, or of the opening balance when that is later. */
  firstDay: string | null;
  /** Only when `date` is after the last file: the last day of the files. That nothing came after it rests on the confirmation of the user (B219). */
  confirmedAfter?: string;
}

/** What a balance after the last file rests on, as a part of a sentence. `confirmedAfter` as in `LedgerComparison`. */
export const confirmedBalanceText = (confirmedAfter: string): string => `volgens je bevestiging dat er na ${longDate(confirmedAfter)} geen transacties meer waren`;

/**
 * The balance of the bank against that of its ledger account at the end of `date` (B230). `startedOn` is the first
 * day after the opening balance or the auditfile: transactions from before it are in there, and can never be booked.
 * `confirmedThrough` is the day up to which the user confirmed that there were no more transactions.
 */
export function compareWithLedger(input: {
  imports: readonly RoundImport[];
  days: readonly { date: string; cents: Cents; unbookedCents: Cents }[];
  ledger: DayTotals;
  date: string;
  startedOn: string | null;
  confirmedThrough?: string | null;
}): LedgerComparison {
  const { imports, days, ledger, date, startedOn, confirmedThrough } = input;
  const files = onlyWalk(imports, days);
  const through = files && confirmedThrough && confirmedThrough > files.connectedThrough && countsAfterFiles(files, imports, days) ? confirmedThrough : files?.connectedThrough;
  const on = (day: string) => {
    const bankCents = balanceOn(files, day, through);
    const ledgerCents = ledger.reduce((sum, l) => (l.date <= day ? sum + l.cents : sum), 0);
    const unbookedCents = days.reduce((sum, d) => (d.date <= day && (startedOn === null || d.date >= startedOn) ? sum + d.unbookedCents : sum), 0);
    return { bankCents, ledgerCents, unbookedCents, differenceCents: bankCents === null ? null : bankCents - ledgerCents - unbookedCents };
  };
  const balances = on(date);
  const result = { date, ...balances, ...(files && balances.bankCents !== null && date > files.connectedThrough && { confirmedAfter: files.connectedThrough }) };
  if (!files || !result.differenceCents) return { ...result, since: null, firstDay: null };
  const start = startedOn !== null && startedOn > files.firstDay ? startedOn : files.firstDay;
  const firstDay = start < date ? start : date;
  return { ...result, since: on(firstDay).differenceCents === 0 ? 'later' : 'start', firstDay };
}

/** What to do about a difference. `startedOn` as in `compareWithLedger`: with an opening balance or auditfile no other one can come (B198). */
export function ledgerAdvice({ since, firstDay, startedOn }: { since: 'start' | 'later'; firstDay: string; startedOn: string | null }): string {
  const day = longDate(firstDay);
  if (since === 'later') return `Op ${day} klopte het nog. Kijk of er daarna een transactie dubbel in staat.`;
  const already = `Het verschil was er op ${day} al`;
  if (startedOn === null) return `${already}: het beginsaldo ontbreekt, of transacties van daarvoor zijn niet ingelezen. Vul de beginbalans in bij Instellingen, Boekhouding importeren, of lees de eerdere bankbestanden in.`;
  const fixed = 'Het beginsaldo van een bankrekening kan niet meer worden gewijzigd in de app.';
  return firstDay <= startedOn
    ? `${already}: het beginsaldo in je boekhouding klopt niet. ${fixed}`
    : `${already}: transacties van daarvoor zijn niet ingelezen, of het beginsaldo in je boekhouding klopt niet. Lees eerst de eerdere bankbestanden in. ${fixed}`;
}

// ===== Reminder =====

export const UPDATE_REMINDERS = ['monthly', 'quarterly', 'off'] as const;
export type UpdateReminder = (typeof UPDATE_REMINDERS)[number];

export interface ReminderDue {
  /** The last day of the month or quarter that is not complete. */
  through: string;
  /** The quarter before this one, when that is not complete either: the VAT return needs it. */
  quarter: { year: number; quarter: number } | null;
}

/** Whether it is time for a round: the month (or quarter) before this one is over and not complete. */
export function reminderDue(input: { updatedThrough: string | null; reminder: UpdateReminder; today: string }): ReminderDue | null {
  const { updatedThrough: done, reminder, today } = input;
  if (reminder === 'off' || done === null) return null;
  const current = quarterOf(today);
  const quarterEnd = addDays(quarterPeriod(current.year, current.quarter).from, -1);
  const through = reminder === 'quarterly' ? quarterEnd : addDays(`${today.slice(0, 7)}-01`, -1);
  if (done >= through) return null;
  const { year, quarter } = quarterOf(quarterEnd);
  return { through, quarter: done < quarterEnd ? { year, quarter } : null };
}

/** Lines of a calendar file have at most 75 bytes (RFC 5545, 3.1); a longer one goes on after a space. */
function fold(line: string): string {
  const parts: string[] = [];
  let part = '';
  let bytes = 0;
  for (const char of line) {
    const size = new TextEncoder().encode(char).length;
    if (bytes + size > 74) {
      parts.push(part);
      part = '';
      bytes = 0;
    }
    part += char;
    bytes += size;
  }
  return [...parts, part].join('\r\n ');
}

/** A calendar file with an appointment that repeats on the first day after every month or quarter (B221). */
export function bankRoundCalendar(input: { reminder: Exclude<UpdateReminder, 'off'>; today: string; url: string; uid: string; stamp: Date }): string {
  const { reminder, today, url, uid, stamp } = input;
  const months = reminder === 'monthly' ? 1 : 3;
  const month = Number(today.slice(5, 7)) - 1;
  const start = new Date(Date.UTC(Number(today.slice(0, 4)), month - (month % months) + months, 1)).toISOString().slice(0, 10);
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Daelder//Bank bijwerken//NL',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${stamp.toISOString().replace(/[-:]|\.\d{3}/g, '')}`,
    `DTSTART;VALUE=DATE:${start.replaceAll('-', '')}`,
    `RRULE:FREQ=MONTHLY;${months > 1 ? `INTERVAL=${months};` : ''}BYMONTHDAY=1`,
    'SUMMARY:Bank bijwerken in Daelder',
    `URL:${url}`,
    `DESCRIPTION:Download je transacties bij de bank en lees ze in: ${url}`,
    'TRANSP:TRANSPARENT',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ]
    .map(fold)
    .join('\r\n');
}
