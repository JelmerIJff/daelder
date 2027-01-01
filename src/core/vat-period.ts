import { formatDateNl } from './sales-invoice';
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

/** What a draft with a date from that day on says. */
export const bookedWithoutVatText = (from: string) => `${noReturnFrom(from)} Met deze datum boek je zonder btw.`;

/** What a quarter from that day on says. */
export const noReturnText = noReturnFrom;

/** How a correction on a closed quarter gets to the tax authority: known only at the next closing, or never with a return. */
export const howCorrectionCounts = (returnFollows: boolean) =>
  returnFollows
    ? 'Of die mee kan in de volgende aangifte of dat er een suppletie nodig is, blijkt bij het afsluiten van het kwartaal.'
    : 'Je doet geen btw-aangifte meer, dus die gaat met een suppletie.';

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

/** Dates that take no VAT entries any more, and why. An empty `from` is everything up to and including `to`. */
export interface ClosedVatRange {
  from: string;
  to: string;
  /** Dutch, to follow "maar". */
  reason: string;
  /** A quarter whose return is closed in the app: its VAT can be corrected (B250). */
  isReturn?: boolean;
}

/** Why this date takes no VAT entries any more, or null when it still does. */
export function vatClosedOn(ranges: readonly ClosedVatRange[], date: string): string | null {
  return ranges.find((r) => r.from <= date && date <= r.to)?.reason ?? null;
}
