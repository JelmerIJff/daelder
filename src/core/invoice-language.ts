import { type Cents, formatEuro } from './money';
import { formatDateNl, formatQuantity } from './sales-invoice';

/**
 * The language of a sales invoice (B196): only what is printed for the customer. The app itself stays Dutch. A new
 * language is an entry here; a missing text is a type error.
 */
export const INVOICE_LANGUAGES = ['nl', 'en'] as const;
export type InvoiceLanguage = (typeof INVOICE_LANGUAGES)[number];

/** As the app names them. */
export const LANGUAGE_NAMES: Record<InvoiceLanguage, string> = { nl: 'Nederlands', en: 'Engels' };

const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const NL_MONTHS = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];
const EN_ORDINALS = ['1st', '2nd', '3rd', '4th'];

/** Dutch notation has the separators the other way around: 1.234,56 and 1,234.56. */
const swapSeparators = (s: string) => s.replace(/[.,]/g, (c) => (c === '.' ? ',' : '.'));

export const formatInvoiceAmount = (language: InvoiceLanguage, cents: Cents): string => (language === 'nl' ? formatEuro(cents) : swapSeparators(formatEuro(cents)));

export const formatInvoiceQuantity = (language: InvoiceLanguage, milli: number): string => (language === 'nl' ? formatQuantity(milli) : swapSeparators(formatQuantity(milli)));

export const formatInvoiceRate = (language: InvoiceLanguage, bps: number): string => `${(bps / 100).toLocaleString(language === 'nl' ? 'nl-NL' : 'en-GB', { maximumFractionDigits: 2 })}%`;

/** With the month written out in English, because the order of day and month in numbers differs between readers. */
export function formatInvoiceDate(language: InvoiceLanguage, date: string): string {
  const dutch = formatDateNl(date);
  return language === 'nl' ? dutch : `${Number(date.slice(8))} ${EN_MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
}

/** `month` is 0 to 11. */
export const monthAndYear = (language: InvoiceLanguage, month: number, year: number): string => `${(language === 'nl' ? NL_MONTHS : EN_MONTHS)[month]} ${year}`;

/** `quarter` is 0 to 3. */
export const quarterAndYear = (language: InvoiceLanguage, quarter: number, year: number): string => (language === 'nl' ? `${quarter + 1}e kwartaal ${year}` : `${EN_ORDINALS[quarter]} quarter ${year}`);

export function countryName(language: InvoiceLanguage, code: string): string {
  try {
    return new Intl.DisplayNames([language], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * The text a VAT code needs on the invoice. The law asks for the words "btw verlegd"; the Belastingdienst also allows
 * English, but says so only for services to other EU countries, so the Dutch words are always there.
 */
export function vatNote(language: InvoiceLanguage, note: string | null): string | null {
  return language === 'en' && note?.trim().toLowerCase() === 'btw verlegd' ? 'Reverse charge (btw verlegd)' : note;
}

/** Whether the text of a VAT code says that the VAT is reverse charged. A code of the user can say something else, such as an exemption. */
export const isReverseCharged = (note: string | null | undefined): boolean => /verlegd|reverse charge/i.test(note ?? '');

/** By the name the app gives them: a code that the user named keeps its name. */
const EN_VAT_NAMES = new Map([
  ['Verkoop 0% binnenland', 'VAT 0%'],
  ['Verkoop vrijgesteld', 'Exempt from VAT'],
  ['Verkoop zonder btw', 'No VAT'],
]);

/** The name of a VAT code that has no text of its own on the invoice. */
export const vatCodeLabel = (language: InvoiceLanguage, name: string): string => (language === 'en' ? (EN_VAT_NAMES.get(name) ?? name) : name);

const nl = {
  draft: 'concept',
  /** In the payment line of a draft, which has no number yet. */
  yourNumber: 'het factuurnummer',
  invoice: 'Factuur',
  creditNote: 'Creditfactuur',
  invoiceNumber: 'Factuurnummer',
  creditNoteNumber: 'Creditfactuurnummer',
  invoiceDate: 'Factuurdatum',
  deliveryDate: 'Leverdatum',
  dueDate: 'Vervaldatum',
  customerNumber: 'Klantnummer',
  reference: 'Referentie',
  attention: 't.a.v.',
  vatId: 'Btw-id',
  credits: (number: string, date: string) => `Creditering van factuur ${number} van ${date}.`,
  description: 'Omschrijving',
  quantity: 'Aantal',
  unitPrice: 'Prijs per eenheid',
  vat: 'Btw',
  amountExclVat: 'Bedrag excl. btw',
  amount: 'Bedrag',
  reversed: 'verlegd',
  vatOver: (rate: string, base: string) => `Btw ${rate} over ${base}`,
  withoutVatOver: (what: string, base: string) => `${what}: ${base} excl. btw`,
  totalExclVat: 'Totaal excl. btw',
  total: 'Totaal',
  totalCredited: 'Totaal te crediteren',
  buyerVatId: 'Btw-id afnemer',
  sellerVatId: 'Btw-id leverancier',
  qr: 'Betalen door te scannen met een bankapp, als de bank dit ondersteunt.',
  pay: (p: { amount: string; date: string; iban: string | null; name: string; number: string }) =>
    `Graag betaling van ${p.amount} voor ${p.date}${p.iban ? ` op ${p.iban} t.n.v. ${p.name}` : ''}, onder vermelding van ${p.number}.`,
  filename: 'factuur',
  creditNoteFilename: 'creditfactuur',
};

export type InvoiceLabels = typeof nl;

const en: InvoiceLabels = {
  draft: 'draft',
  yourNumber: 'the invoice number',
  invoice: 'Invoice',
  creditNote: 'Credit note',
  invoiceNumber: 'Invoice number',
  creditNoteNumber: 'Credit note number',
  invoiceDate: 'Invoice date',
  deliveryDate: 'Date of supply',
  dueDate: 'Due date',
  customerNumber: 'Customer number',
  reference: 'Reference',
  attention: 'Attn.',
  vatId: 'VAT ID',
  credits: (number, date) => `This credits invoice ${number} of ${date}.`,
  description: 'Description',
  quantity: 'Quantity',
  unitPrice: 'Unit price',
  vat: 'VAT',
  amountExclVat: 'Amount excl. VAT',
  amount: 'Amount',
  reversed: 'reverse charge',
  vatOver: (rate, base) => `VAT ${rate} on ${base}`,
  withoutVatOver: (what, base) => `${what}: ${base} excl. VAT`,
  totalExclVat: 'Total excl. VAT',
  total: 'Total',
  totalCredited: 'Total credited',
  buyerVatId: 'VAT ID customer',
  sellerVatId: 'VAT ID supplier',
  qr: 'Scan with a banking app to pay, if the bank supports this.',
  pay: (p) => `Please pay ${p.amount} by ${p.date}${p.iban ? ` to ${p.iban} in the name of ${p.name}` : ''}, quoting ${p.number}.`,
  filename: 'invoice',
  creditNoteFilename: 'credit-note',
};

const LABELS: Record<InvoiceLanguage, InvoiceLabels> = { nl, en };
export const invoiceLabels = (language: InvoiceLanguage): InvoiceLabels => LABELS[language];
