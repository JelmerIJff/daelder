import { type Cents } from './money';
import { type Period, quarterOf, quarterPeriod } from './reports';
import { addDays, formatDateNl, quarterName } from './sales-invoice';
import { type VatDirection } from './vat';

/**
 * Whether an administration files VAT returns (B82): per quarter, or not at all. Without returns there is no
 * VAT in the books: VAT on a purchase is part of the costs, invoices have no VAT, and no journal line has a
 * VAT rubric (the database refuses it, 0016).
 */
export const VAT_PERIODS = ['quarter', 'none'] as const;
export type VatPeriod = (typeof VAT_PERIODS)[number];

/**
 * The choice with the day from which the administration files no return any more (B270), for example with the small
 * businesses scheme (KOR): the first day of a quarter, or null. Only with returns per quarter.
 */
export interface VatSetting {
  vatPeriod: VatPeriod;
  vatExemptFrom: string | null;
}

/**
 * Whether a document has VAT for a return (B270). `date` is the day its VAT belongs on, before a correction on a closed
 * quarter gets its VAT date: that one can lie after the day without returns. Without a date yet it still has.
 */
export function vatPeriodOn({ vatPeriod, vatExemptFrom }: VatSetting, date: string | null): VatPeriod {
  return vatPeriod === 'none' || (vatExemptFrom !== null && date !== null && date >= vatExemptFrom) ? 'none' : 'quarter';
}

const noReturnFrom = (from: string) => `Vanaf ${formatDateNl(from)} doe je geen btw-aangifte meer.`;

/** Why a booking with VAT is refused from that day on. */
export const noVatAfterText = (from: string) => `${noReturnFrom(from)} Boek zonder btw: kies de btw-code zonder btw en neem het hele bedrag als kosten of omzet.`;

/** Why a manual entry with a line on Te betalen or Te vorderen btw without a rubric is refused from that day on. */
export const noVatAccountAfterText = (from: string) =>
  `${noReturnFrom(from)} Op Te betalen btw en Te vorderen btw boek je dan alleen nog een overboeking naar Btw-afdracht of een correctie op een kwartaal van ervoor.`;

/** A journal line of an entry with VAT. `document`: an entry and its reversal have the same, as do an invoice and its credit notes. */
export interface VatLineOfDocument {
  document: string;
  amountCents: Cents;
  vatRubric: string | null;
  vatComponent: string | null;
  systemRole: string | null;
}

/**
 * The first line of a document whose VAT is not cancelled out, or null when nothing is left for a return: over all lines
 * together every rubric and both VAT accounts come to nothing (B270). The database computes the same
 * (`app.has_vat_left_from`, 0052).
 */
export function documentWithVatLeft<T extends VatLineOfDocument>(lines: readonly T[]): T | null {
  const left = (of: readonly T[]) => {
    const sums = new Map<string, Cents>();
    const add = (key: string, cents: Cents) => sums.set(key, (sums.get(key) ?? 0) + cents);
    for (const l of of) {
      if (l.vatRubric !== null) add(`${l.vatRubric} ${l.vatComponent}`, l.amountCents);
      if (l.systemRole === 'vat_payable' || l.systemRole === 'vat_receivable') add(l.systemRole, l.amountCents);
    }
    return [...sums.values()].some((cents) => cents !== 0);
  };
  if (!left(lines)) return null;
  const documents = new Map<string, T[]>();
  for (const l of lines) documents.set(l.document, [...(documents.get(l.document) ?? []), l]);
  return [...documents.values()].find(left)?.[0] ?? null;
}

/** What a draft with a date from that day on says. */
export const bookedWithoutVatText = (from: string) => `${noReturnFrom(from)} Met deze datum boek je zonder btw.`;

/**
 * Why an invoice for a supply of before that day cannot become final with a date from it on: it has VAT, as the exemption
 * only covers supplies made while it applies (B199), and no return takes that VAT along.
 */
export const supplyBeforeDayText = (from: string) =>
  `De leverdatum ligt voor ${formatDateNl(from)}, toen je nog btw-aangifte deed. Voor een levering van voor die dag geldt de vrijstelling niet, dus hier hoort btw op. ` +
  `Met een factuurdatum vanaf ${formatDateNl(from)} kan Daelder die btw in geen aangifte zetten, dus zo kan de factuur niet definitief worden. Geef de factuur een datum tot en met ${formatDateNl(addDays(from, -1))} als je haar toen hebt uitgereikt, of vraag de Belastingdienst hoe je deze btw aangeeft.`;

/** What a credit note without VAT on an invoice with VAT says (B199, B270). */
export const creditWithoutVatText = (from: string) =>
  `Deze creditfactuur heeft geen btw, omdat je vanaf ${formatDateNl(from)} geen btw-aangifte meer doet. De btw van de oorspronkelijke factuur vraag je zelf terug bij de Belastingdienst.`;

const PRIVATE_USE = 'Privégebruik (1d) en de jaarlijkse correcties zitten niet in de app. Controleer ze bij de aangifte over het laatste tijdvak van het jaar.';

/**
 * The reminder of private use in a VAT report over this period (O7, B287), or null. It belongs to the last return of each
 * year: over the fourth quarter, and in the year of the day without returns over the quarter before that day. A year
 * without any return has none. The quarters are named when one of them is not the fourth.
 */
export function privateUseNotice(period: Period, vatExemptFrom: string | null): string | null {
  const lastReturn = vatExemptFrom === null ? null : quarterOf(addDays(vatExemptFrom, -1));
  const quarters: { year: number; quarter: number }[] = [];
  for (let year = Number(period.from.slice(0, 4)); year <= Number(period.to.slice(0, 4)); year++) {
    if (lastReturn && year > lastReturn.year) break;
    const last = lastReturn?.year === year ? lastReturn : { year, quarter: 4 };
    const { from, to } = quarterPeriod(year, last.quarter);
    if (period.from <= to && period.to >= from) quarters.push(last);
  }
  if (quarters.length === 0) return null;
  if (quarters.every((q) => q.quarter === 4)) return PRIVATE_USE;
  const names = quarters.map((q) => quarterName(q));
  const noMore = `vanaf ${formatDateNl(vatExemptFrom!)} doe je geen btw-aangifte meer.`;
  if (names.length === 1) return `${PRIVATE_USE} Dat is ${names[0]}, want ${noMore}`;
  return `${PRIVATE_USE} Dat zijn ${names.slice(0, -1).join(', ')} en ${names.at(-1)}. V${noMore.slice(1)}`;
}

/** What a quarter from that day on says. */
export const noReturnText = noReturnFrom;

/** How a correction on a closed quarter gets to the tax authority: known only at the next closing, or never with a return. */
export const howCorrectionCounts = (returnFollows: boolean) =>
  returnFollows
    ? 'Of die mee kan in de volgende aangifte of dat er een suppletie nodig is, blijkt bij het afsluiten van het kwartaal.'
    : 'Je doet geen btw-aangifte meer, dus die gaat met een suppletie.';

/** What a draft credit note says when none of its lines has VAT while its invoice had, and returns are still filed on its date (B270). */
export const CREDIT_LINES_WITHOUT_VAT =
  'De regels van deze creditfactuur hebben geen btw, maar de factuur had btw en met deze datum doe je nog btw-aangifte. Controleer de btw-codes en de bedragen.';

/** Why books that would start on `start` cannot be taken over yet, or null: the day without returns does not lie before the start. `what`: what starts them. */
export const dayBeforeStartText = ({ vatExemptFrom }: VatSetting, start: string, what: 'deze auditfile' | 'deze beginbalans'): string | null =>
  vatExemptFrom !== null && vatExemptFrom < start
    ? `Bij Instellingen staat dat je vanaf ${formatDateNl(vatExemptFrom)} geen btw-aangifte meer doet, maar met ${what} begint je boekhouding in Daelder pas op ${formatDateNl(start)}. ` +
      'Maak die dag daar eerst leeg, of kies de eerste dag van een later kwartaal.'
    : null;

/** What both a VatCodeDef and a row of vat_codes have. */
interface CodeLike {
  code: string;
  direction: string;
  mechanism: string;
  baseRubric: string | null;
  vatRubric: string | null;
  deductionRubric: string | null;
}

/** Whether a VAT code computes VAT or ends up in a return, so that it cannot be used without VAT returns. */
export function belongsInVatReturn(c: CodeLike): boolean {
  return c.mechanism !== 'none' || c.baseRubric !== null || c.vatRubric !== null || c.deductionRubric !== null;
}

/** Te vorderen btw, Te betalen btw and Btw-afdracht: without VAT returns nothing is booked there (B115). */
export const VAT_ACCOUNT_ROLES: ReadonlySet<string | null> = new Set(['vat_payable', 'vat_receivable', 'vat_settlement']);

const STANDARD_CODE: Record<VatDirection, string> = { purchase: 'IGEEN', sales: 'VGEEN' };

/** The code the app itself puts on a line without VAT. It stays in use, so it cannot be archived (B239). */
export const isStandardCodeWithoutVat = (code: string): boolean => Object.values(STANDARD_CODE).includes(code);

/** The code for amounts without VAT in the books (IGEEN or VGEEN), or another one that does the same. */
export function codeWithoutVat<T extends CodeLike>(codes: Iterable<T>, direction: VatDirection): T | null {
  const fitting = [...codes].filter((c) => c.direction === direction && !belongsInVatReturn(c));
  return fitting.find((c) => c.code === STANDARD_CODE[direction]) ?? fitting[0] ?? null;
}

/** Dates that take no VAT entries any more, and why. An empty `from` is everything up to and including `to`: a closed year, or what lies before the start of the books. */
export interface ClosedVatRange {
  from: string;
  to: string;
  /** Dutch, to follow "maar". */
  reason: string;
  /** A quarter whose return is closed in the app: its VAT can be corrected (B250). */
  isReturn?: boolean;
  /** A closed fiscal year, with everything before it. */
  isYear?: boolean;
  /** What lies before the start date that was set, without an import: nothing else refuses VAT there (B300). */
  isStartOnly?: boolean;
}

/** Why this date takes no VAT entries any more, or null when it still does. */
export function vatClosedOn(ranges: readonly ClosedVatRange[], date: string): string | null {
  return ranges.find((r) => r.from <= date && date <= r.to)?.reason ?? null;
}
