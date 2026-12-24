import { type Cents, formatEuro } from './money';
import { type PurchaseWarning } from './purchase';
import { formatDateNl } from './sales-invoice';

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
