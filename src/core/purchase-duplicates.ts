import { containsDocumentNumber, namesMatch } from './bank-matching';
import { normalizeIban } from './bank-statement';
import { type Cents, formatEuro } from './money';
import { type PurchaseWarning } from './purchase';
import { formatDateNl } from './sales-invoice';
import { shiftDate } from './vat-closing';

/**
 * Recognizing the same purchase document entered twice, for example as pdf and as photo (B71). Two
 * levels: the same invoice number is a duplicate that booking asks to confirm; the same date and
 * total is only a hint. Always per supplier: different suppliers may use the same number.
 */

export interface DuplicateCandidate {
  id: string;
  status: 'draft' | 'booked' | 'reversed';
  invoiceNumber: string | null;
  invoiceDate: string | null;
  currency: string;
  /** Total payable in euro; null while incomplete. */
  totalCents: Cents | null;
  /** Total in the document currency; null for a euro document. */
  totalForeignCents: Cents | null;
}

export interface DuplicateMatch {
  kind: 'number' | 'date_and_amount';
  document: DuplicateCandidate;
}

/** "vh 2026-0042" -> "VH20260042". Leading zeros stay. Null when nothing is left to compare. */
export function normalizeInvoiceNumber(number: string | null): string | null {
  const n = (number ?? '').normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
  return n === '' ? null : n;
}

/** The total in the currency of the document. */
const statedTotal = (d: DuplicateCandidate) => (d.currency === 'EUR' ? d.totalCents : d.totalForeignCents);

/** The documents among `others` (of the same supplier) that may be the same document as `doc`, matches on number first. */
export function findPurchaseDuplicates(doc: DuplicateCandidate, others: readonly DuplicateCandidate[]): DuplicateMatch[] {
  const number = normalizeInvoiceNumber(doc.invoiceNumber);
  const total = statedTotal(doc);
  const matches: DuplicateMatch[] = [];
  for (const o of others) {
    if (o.id === doc.id || o.status === 'reversed') continue;
    const otherTotal = statedTotal(o);
    // An invoice and its credit note have opposite signs and are never each other's duplicate.
    if (total && otherTotal && Math.sign(total) !== Math.sign(otherTotal)) continue;
    if (number !== null && number === normalizeInvoiceNumber(o.invoiceNumber)) matches.push({ kind: 'number', document: o });
    else if (total && total === otherTotal && doc.currency === o.currency && doc.invoiceDate !== null && doc.invoiceDate === o.invoiceDate) {
      matches.push({ kind: 'date_and_amount', document: o });
    }
  }
  return [...matches.filter((m) => m.kind === 'number'), ...matches.filter((m) => m.kind === 'date_and_amount')];
}

export function duplicateWarning({ kind, document: d }: DuplicateMatch): PurchaseWarning {
  const other = d.status === 'draft' ? 'ander concept' : 'ander geboekt stuk';
  if (kind === 'number') {
    const facts = [d.invoiceDate ? formatDateNl(d.invoiceDate) : null, d.totalCents !== null ? formatEuro(d.totalCents) : null].filter(Boolean).join(', ');
    return {
      code: 'duplicate_invoice_number',
      message: `Factuurnummer ${d.invoiceNumber} van deze leverancier staat ook op een ${other}${facts ? ` (${facts})` : ''}.`,
      purchaseDocumentId: d.id,
    };
  }
  return {
    code: 'duplicate_date_amount',
    message: `Een ${other} van deze leverancier heeft dezelfde datum en hetzelfde bedrag (${d.invoiceNumber ? `factuurnummer ${d.invoiceNumber}` : 'zonder factuurnummer'}). Controleer of het niet hetzelfde stuk is.`,
    purchaseDocumentId: d.id,
  };
}

/**
 * A bank payment that was already booked as costs, by a booking rule or directly, before its document
 * came in. Booking the document as well would count the costs and the VAT twice.
 */
export interface DirectPayment {
  id: string;
  bookingDate: string;
  /** From the bank: negative is paid. */
  amountCents: Cents;
  counterpartyName: string | null;
  counterpartyIban: string | null;
  /** Description and payment references together. */
  text: string;
}

export interface PaidDocument {
  invoiceNumber: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  /** Total payable in euro; null while incomplete. */
  totalCents: Cents | null;
  supplierName: string | null;
  supplierIbans: readonly string[];
}

/** A payment may come some days before the document, for example for an online order. */
const DAYS_BEFORE = 7;
const DAYS_AFTER_DUE = 30;
/** With the document number in the text, a late payment still counts. */
const DAYS_AFTER_WITH_NUMBER = 365;

/** The booking dates to look at for a document of this date. */
export function directPaymentWindow(invoiceDate: string): { from: string; to: string } {
  return { from: shiftDate(invoiceDate, -DAYS_BEFORE), to: shiftDate(invoiceDate, DAYS_AFTER_WITH_NUMBER) };
}

/**
 * The payment that most likely paid this document, or null. Two of these three must agree: document
 * number, exact amount, supplier (IBAN or name). Without the number the payment must also be close
 * in date, so that another month of a subscription does not count.
 */
export function findDirectPayment(doc: PaidDocument, payments: readonly DirectPayment[]): DirectPayment | null {
  if (!doc.invoiceDate || doc.totalCents === 0) return null;
  const { from, to } = directPaymentWindow(doc.invoiceDate);
  const lastWithoutNumber = shiftDate(doc.dueDate && doc.dueDate > doc.invoiceDate ? doc.dueDate : doc.invoiceDate, DAYS_AFTER_DUE);
  const ibans = new Set(doc.supplierIbans.map(normalizeIban));
  const hits = payments.flatMap((p) => {
    if (p.bookingDate < from || p.bookingDate > to) return [];
    if (doc.totalCents !== null && Math.sign(p.amountCents) === Math.sign(doc.totalCents)) return [];
    const number = doc.invoiceNumber !== null && containsDocumentNumber(p.text, doc.invoiceNumber);
    const amount = doc.totalCents !== null && p.amountCents === -doc.totalCents;
    const iban = normalizeIban(p.counterpartyIban);
    const supplier = (iban !== null && ibans.has(iban)) || namesMatch(p.counterpartyName, doc.supplierName);
    if (Number(number) + Number(amount) + Number(supplier) < 2) return [];
    if (!number && p.bookingDate > lastWithoutNumber) return [];
    return [{ p, number }];
  });
  hits.sort((a, b) => Number(b.number) - Number(a.number) || (a.p.bookingDate < b.p.bookingDate ? -1 : a.p.bookingDate > b.p.bookingDate ? 1 : a.p.id < b.p.id ? -1 : 1));
  return hits[0]?.p ?? null;
}

/** What to do depends on whether the document is booked too, and whether the payment can still be reversed. */
export function directPaymentWarning(p: DirectPayment, { booked, periodClosed }: { booked: boolean; periodClosed: boolean }): PurchaseWarning {
  const reversible = booked
    ? 'De kosten en de btw tellen nu dubbel. Boek die bankboeking tegen en koppel de transactie aan dit stuk.'
    : 'Boek die bankboeking eerst tegen, boek dan dit stuk en koppel de transactie eraan.';
  const closed = booked
    ? 'De kosten en de btw tellen nu dubbel. De bankboeking valt in een afgesloten periode en kan niet meer worden tegengeboekt. Boek daarom dit stuk tegen.'
    : 'Die boeking valt in een afgesloten periode en kan niet meer worden tegengeboekt. De kosten en de btw tellen daar al mee: boek dit stuk niet ook nog, maar bewaar het als concept.';
  return {
    code: 'payment_booked_directly',
    message: `De banktransactie van ${formatDateNl(p.bookingDate)} van ${formatEuro(Math.abs(p.amountCents))}${p.counterpartyName ? ` (${p.counterpartyName})` : ''} is al rechtstreeks als kosten geboekt en lijkt bij dit stuk te horen. ${periodClosed ? closed : reversible}`,
    bankTransactionId: p.id,
  };
}
