import { type Cents, formatEuro } from './money';
import { type ImportedDate, type QuarterBooks, type Range, auditfiles, isWithoutReturn, quarterState } from './quarter-state';
import { formatDateNl } from './sales-invoice';
import { quarterOf, shiftDate } from './vat-closing';

/**
 * A quarter that is not all in Daelder (B258): of one that is closed here the first part was imported or lies before the
 * start of the bookkeeping. The return over a quarter that was imported in part takes the figures of the previous package
 * over those days (B268). And of a quarter that was filed with the previous package, entries of its own can be in no return.
 */

export interface OutsideReturn {
  reason: 'imported' | 'before_start';
  /** The last day of the quarter of which Daelder does not have the VAT itself: the last day of the quarter when it has none of it. */
  through: string;
  message: string;
  /** Set when a balance stays on the VAT accounts with this return: the message says why and what to do. */
  balanceLeft?: true;
}

/**
 * Why a balance stays on the VAT accounts after the return of a quarter with figures of the previous package (B268).
 * `books`: VAT of earlier quarters from the import, or VAT of the imported days that was transferred to Btw-afdracht already.
 * `figures`: the VAT in the figures is not what the auditfile put on the VAT accounts in those days.
 */
export type BalanceLeft = 'books' | 'figures' | 'both';

const TAKE_OVER = 'Neem ze over uit je vorige pakket en tel ze erbij op voordat je aangifte doet, ook bij een suppletie.';
/** Of imported days the VAT is in the ledger, and no closing here takes it off the VAT accounts. */
const ADD_UP =
  'Tel de exacte bedragen van de twee pakketten bij elkaar op en rond daarna pas af. De btw over de dagen uit de auditfile staat nog op Te betalen btw en Te vorderen btw. Boek dat saldo met een memoriaalboeking zonder btw-codes naar Btw-afdracht, anders klopt Btw-afdracht niet met wat je betaalt.';
const TAKE_OVER_IF_ANY = 'neem die dan over uit je vorige pakket en tel die erbij op voordat je aangifte doet, ook bij een suppletie.';

const BOOKS_LEFT =
  'Dat is btw van eerdere kwartalen, of btw van de geïmporteerde dagen die je al zelf naar Btw-afdracht hebt geboekt. ' +
  'Is het het laatste, boek je eigen overboeking dan tegen. Anders boek je het saldo met een memoriaalboeking zonder btw-codes naar Btw-afdracht.';
const SORT_OUT = 'Zoek in je vorige pakket uit waar dat verschil vandaan komt, en boek het met een memoriaalboeking zonder btw-codes naar de rekening waar het hoort.';
const ON_ACCOUNTS = 'wat de auditfile in die dagen op de btw-rekeningen zette';

/**
 * What to say about a balance that stays on the VAT accounts, or null. While the quarter is open the figures can still
 * change, and the form says what they differ from: then only what the books leave is said here.
 */
function balanceLeftText(left: BalanceLeft | null, closed: boolean): string | null {
  if (left === null || (!closed && left === 'figures')) return null;
  const stays = `${closed ? 'Er' : 'Na het afsluiten'} staat ${closed ? '' : 'er '}nog een saldo op Te betalen btw of Te vorderen btw`;
  if (left === 'figures') return `${stays}: de btw in de cijfers van je vorige pakket is anders dan ${ON_ACCOUNTS}. ${SORT_OUT}`;
  return `${stays}. ${BOOKS_LEFT}${closed && left === 'both' ? ` Daarnaast is de btw in de cijfers van je vorige pakket anders dan ${ON_ACCOUNTS}. ${SORT_OUT}` : ''}`;
}

/** The last imported day of a quarter with a return here of which an auditfile holds the first part; null for any other quarter. */
export function importedThrough(range: Range, books: QuarterBooks): string | null {
  const state = quarterState(range, books);
  if (state === 'imported' || state === 'before_start' || isWithoutReturn(range.start, books) || (books.start !== null && range.end < books.start)) return null;
  return auditfiles(books).map((i) => i.to).filter((to) => range.start <= to && to < range.end).sort().at(-1) ?? null;
}

/**
 * The first part of a quarter of which Daelder does not have the VAT itself, and what that means for its return. Only for
 * a quarter with a return here: of the others the previous package has the whole return.
 *
 * `withPrior`: the closed return holds the figures of the previous package (B268); one from before that rule does not.
 * `balanceLeft`: why closing with these figures leaves a balance on the VAT accounts.
 */
export function outsideReturn(range: Range, books: QuarterBooks, { withPrior = false, balanceLeft = null }: { withPrior?: boolean; balanceLeft?: BalanceLeft | null } = {}): OutsideReturn | null {
  const state = quarterState(range, books);
  if (state === 'imported' || state === 'before_start' || isWithoutReturn(range.start, books)) return null;
  const { start, end } = range;
  // The lock of a closed year lies over the quarters before the start too, and those have no return.
  if (books.start !== null && end < books.start) return null;
  const fileEnd = importedThrough(range, books);
  const beforeStart = books.vatStart !== null && books.vatStart > start ? [shiftDate(books.vatStart, -1), end].sort()[0]! : null;
  const begins = books.vatStart && formatDateNl(books.vatStart);
  if (fileEnd) {
    const later = beforeStart !== null && beforeStart > fileEnd;
    const through = later ? beforeStart : fileEnd;
    if (state === 'open' || withPrior) {
      const message = [
        state === 'open'
          ? `De dagen tot en met ${formatDateNl(fileEnd)} komen uit de auditfile. Hun cijfers tellen mee in deze aangifte. Vergelijk ze bij het afsluiten met het btw-overzicht van je vorige pakket over die dagen.`
          : `De cijfers tot en met ${formatDateNl(fileEnd)} komen uit je vorige pakket en zitten in deze aangifte.`,
        ...(later ? [`De dagen daarna tot en met ${formatDateNl(through)} zitten er niet in, want je boekhouding in Daelder begint op ${begins}. Had je toen al btw aan te geven, ${TAKE_OVER_IF_ANY}`] : []),
      ];
      const left = balanceLeftText(balanceLeft, state !== 'open');
      return { reason: 'imported', through, message: [...message, ...(left ? [left] : [])].join(' '), ...(left ? { balanceLeft: true as const } : {}) };
    }
    const which = `De cijfers tot en met ${formatDateNl(through)} zitten niet in deze aangifte`;
    const why = later ? `: de dagen tot en met ${formatDateNl(fileEnd)} komen uit de auditfile, en je boekhouding in Daelder begint pas op ${begins}` : ', want die dagen komen uit de auditfile';
    return { reason: 'imported', through, message: `${which}${why}. ${TAKE_OVER} ${ADD_UP}` };
  }
  if (beforeStart === null) return null;
  return {
    reason: 'before_start',
    through: beforeStart,
    message:
      beforeStart === end
        ? `Dit hele kwartaal ligt voor de dag waarop je boekhouding in Daelder begint, ${begins}, dus de cijfers ervan zitten niet in deze aangifte. Had je toen al btw aan te geven, ${TAKE_OVER_IF_ANY}`
        : `De cijfers tot en met ${formatDateNl(beforeStart)} zitten niet in deze aangifte, want je boekhouding in Daelder begint op ${begins}. Had je daarvoor al btw aan te geven, ${TAKE_OVER_IF_ANY}`,
  };
}

/** What the user recorded about that VAT (B266). `at`: the day, yyyy-mm-dd. */
export interface OwnVatHandled {
  at: string;
  by: string | null;
  note: string | null;
}

export function ownVatHandledText({ at, by, note }: OwnVatHandled): string {
  return `Afgehandeld op ${formatDateNl(at)}${by ? ` door ${by}` : ''}.${note ? ` Notitie: ${note}` : ''}`;
}

/** What to do about entries of its own with VAT in a quarter that was filed with the previous package, and that it was done. */
export function ownVatInImportedQuarterText({ count, netVatCents, handled = null }: { count: number; netVatCents: Cents; handled?: OwnVatHandled | null }): string {
  const text = whatToDo(count, netVatCents);
  return handled ? `${text} ${ownVatHandledText(handled)}` : text;
}

function whatToDo(count: number, netVatCents: Cents): string {
  const one = count === 1;
  const which = `In dit kwartaal ${one ? 'staat 1 boeking' : `staan ${count} boekingen`} van jezelf met btw, per saldo `;
  const filed = 'Het kwartaal is met je vorige pakket aangegeven, dus deze';
  if (netVatCents === 0) {
    return `${which}geen btw. ${filed} ${one ? 'boeking zit' : 'boekingen zitten'} in geen aangifte van Daelder. Kijk na of die aangifte daardoor verandert, en verbeter haar dan zelf.`;
  }
  return `${which}${formatEuro(Math.abs(netVatCents))} ${netVatCents > 0 ? 'te betalen' : 'terug'}. ${filed} btw zit in geen aangifte van Daelder. Verbeter die aangifte zelf: tot en met EUR 1.000 tel je het bedrag bij je volgende aangifte op, daarboven doe je een suppletie. Boek het bedrag daarna met een memoriaalboeking zonder btw-codes naar Btw-afdracht.`;
}

/** Said before and after the import of an auditfile that stops inside a VAT quarter; null when it does not. */
export function splitQuarterWarning(endDate: string): string | null {
  const q = quarterOf(endDate);
  if (q.end === endDate) return null;
  return `De auditfile loopt tot en met ${formatDateNl(endDate)}, en dat is niet de laatste dag van een btw-kwartaal. Kwartaal ${q.quarter} van ${q.year} sluit je af in Daelder, met de cijfers van de dagen tot en met ${formatDateNl(endDate)} erbij. Daelder vult die in uit de auditfile. Vergelijk ze bij het afsluiten met het btw-overzicht van je vorige pakket over die dagen.`;
}

export const BEFORE_IMPORTED_PERIOD = 'Deze datum ligt voor de geïmporteerde periode. Wat daarvoor is gebeurd, zit al in de beginbalans van de auditfile.';

/** The code of the warning with this text, where a draft has warnings. */
export const IMPORTED_DATE = 'imported_date';

/** What a draft says about a date with which it cannot be booked (B267). `what`: how the text names it. */
export function importedDateText(date: ImportedDate, what: 'de factuur' | 'de bon' | 'de boeking'): string {
  if (date.where === 'before') return BEFORE_IMPORTED_PERIOD;
  return `Deze datum ligt in de periode die uit je vorige pakket komt, tot en met ${formatDateNl(date.through)}. Met deze datum kan ${what} niet definitief worden. Kies een datum vanaf ${formatDateNl(shiftDate(date.through, 1))}.`;
}
