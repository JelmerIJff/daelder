import { formatDateNl } from './sales-invoice';

/** The invoice details a text can refer to (B195). */
export interface InvoiceTextValues {
  invoiceDate: string;
  dueDate: string;
  /** A draft has no number yet; pass what should stand there until then. */
  number: string;
  customer: string;
  attention: string | null;
}

/** Stands for the invoice number on a draft. */
export const DRAFT_NUMBER = 'concept';

const MONTHS = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];

const yearOf = (v: InvoiceTextValues) => Number(v.invoiceDate.slice(0, 4));
/** Months since year 0, so that adding and subtracting crosses a year by itself. */
const monthIndex = (v: InvoiceTextValues) => yearOf(v) * 12 + Number(v.invoiceDate.slice(5, 7)) - 1;
const month = (index: number) => `${MONTHS[index % 12]} ${Math.floor(index / 12)}`;
const quarter = (index: number) => `${(index % 4) + 1}e kwartaal ${Math.floor(index / 4)}`;
const quarterIndex = (v: InvoiceTextValues) => Math.floor(monthIndex(v) / 3);

const PLACEHOLDERS = new Map<string, (v: InvoiceTextValues) => string>([
  ['maand', (v) => month(monthIndex(v))],
  ['vorige_maand', (v) => month(monthIndex(v) - 1)],
  ['volgende_maand', (v) => month(monthIndex(v) + 1)],
  ['kwartaal', (v) => quarter(quarterIndex(v))],
  ['vorig_kwartaal', (v) => quarter(quarterIndex(v) - 1)],
  ['jaar', (v) => String(yearOf(v))],
  ['vorig_jaar', (v) => String(yearOf(v) - 1)],
  ['volgend_jaar', (v) => String(yearOf(v) + 1)],
  ['factuurnummer', (v) => v.number],
  ['factuurdatum', (v) => formatDateNl(v.invoiceDate)],
  ['vervaldatum', (v) => formatDateNl(v.dueDate)],
  ['klant', (v) => v.customer],
  ['contactpersoon', (v) => v.attention?.trim() || v.customer],
]);

/** Every placeholder with its braces, for the explanation in the app and in the MCP tools. */
export const PLACEHOLDER_NAMES = [...PLACEHOLDERS.keys()].map((name) => `{${name}}`);

/**
 * Fills in the placeholders of an invoice text. The text is read once, so a customer name with braces in it is never
 * filled in itself. What is not a known placeholder stays as typed.
 */
export function fillInvoiceText(text: string, values: InvoiceTextValues): string {
  return text.replace(/\{([^{}]*)\}/g, (typed, name: string) => PLACEHOLDERS.get(name)?.(values) ?? typed);
}

/** What looks like a placeholder but is not one, such as a typing error. Each once, with its braces. */
export function unknownPlaceholders(texts: readonly (string | null | undefined)[]): string[] {
  const found = texts.flatMap((t) => [...(t ?? '').matchAll(/\{([\p{L}][\p{L}_ -]*)\}/gu)]);
  return [...new Set(found.filter((m) => !PLACEHOLDERS.has(m[1]!)).map((m) => m[0]))];
}
