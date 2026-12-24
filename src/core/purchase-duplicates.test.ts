import { describe, expect, it } from 'vitest';
import { type DuplicateCandidate, duplicateWarning, findPurchaseDuplicates, normalizeInvoiceNumber } from './purchase-duplicates';

/** Invented documents of one supplier; the caller only passes documents of the same supplier. */
function doc(overrides: Partial<DuplicateCandidate> = {}): DuplicateCandidate {
  return { id: 'a', status: 'booked', invoiceNumber: 'VH-2026-0042', invoiceDate: '2026-03-02', currency: 'EUR', totalCents: 12100, totalForeignCents: null, ...overrides };
}
const kinds = (d: DuplicateCandidate, others: DuplicateCandidate[]) => findPurchaseDuplicates(d, others).map((m) => [m.document.id, m.kind]);

describe('normalizing an invoice number', () => {
  it('ignores case, spaces and punctuation', () => {
    for (const n of ['VH-2026-0042', 'vh 2026 0042', 'VH/2026.0042', ' vh20260042 ']) expect(normalizeInvoiceNumber(n), n).toBe('VH20260042');
  });
  it('keeps leading zeros: 0042 and 42 are different numbers', () => {
    expect(normalizeInvoiceNumber('0042')).not.toBe(normalizeInvoiceNumber('42'));
  });
  it('is null without a letter or digit', () => {
    for (const n of [null, '', '  ', '-', '...']) expect(normalizeInvoiceNumber(n)).toBeNull();
  });
});

describe('duplicates of a purchase document of the same supplier', () => {
  const draft = doc({ id: 'new', status: 'draft' });

  it('the same number is a duplicate, whatever the date and amount', () => {
    expect(kinds(draft, [doc({ invoiceNumber: 'vh 2026 0042', invoiceDate: '2026-05-01', totalCents: 5000 })])).toEqual([['a', 'number']]);
  });
  it('the same number still counts when a total is not known yet', () => {
    expect(kinds(doc({ id: 'new', status: 'draft', totalCents: null }), [doc()])).toEqual([['a', 'number']]);
  });
  it('the same date and total with another or no number is a possible duplicate', () => {
    expect(kinds(draft, [doc({ invoiceNumber: 'VH-2026-0047' })])).toEqual([['a', 'date_and_amount']]);
    expect(kinds(doc({ id: 'new', status: 'draft', invoiceNumber: null }), [doc({ invoiceNumber: null })])).toEqual([['a', 'date_and_amount']]);
  });
  it('a monthly subscription is not a duplicate: other number and date, same amount', () => {
    expect(kinds(draft, [doc({ invoiceNumber: 'VH-2026-0041', invoiceDate: '2026-02-02' })])).toEqual([]);
  });
  it('the same date with another total is not a duplicate', () => {
    expect(kinds(draft, [doc({ invoiceNumber: 'VH-2026-0043', totalCents: 12101 })])).toEqual([]);
  });
  it('a credit note is not a duplicate of the invoice, also with the same number', () => {
    expect(kinds(draft, [doc({ totalCents: -12100 })])).toEqual([]);
    expect(kinds(doc({ id: 'new', totalCents: -12100 }), [doc({ totalCents: -12100 })])).toEqual([['a', 'number']]);
  });
  it('a foreign amount is compared in its own currency, also without a rate', () => {
    const usd = { currency: 'USD', invoiceNumber: null, totalForeignCents: 2000 };
    expect(kinds(doc({ ...usd, id: 'new', totalCents: null }), [doc({ ...usd, totalCents: 1843 })])).toEqual([['a', 'date_and_amount']]);
    expect(kinds(doc({ invoiceNumber: null, id: 'new', totalCents: 2000 }), [doc({ ...usd, totalCents: 1843 })])).toEqual([]);
    expect(kinds(doc({ ...usd, id: 'new', invoiceNumber: 'X1', totalCents: null }), [doc({ ...usd, invoiceNumber: 'X1', totalCents: -1843, totalForeignCents: -2000 })])).toEqual([]);
  });
  it('empty drafts are not duplicates of each other', () => {
    const empty = { invoiceNumber: null, invoiceDate: null, totalCents: null };
    expect(kinds(doc({ ...empty, id: 'new' }), [doc(empty)])).toEqual([]);
    expect(kinds(doc({ invoiceNumber: null, id: 'new', totalCents: 0 }), [doc({ invoiceNumber: null, totalCents: 0 })])).toEqual([]);
  });
  it('reversed documents and the document itself do not count', () => {
    expect(kinds(draft, [doc({ status: 'reversed' }), draft])).toEqual([]);
  });
  it('gives matches on number first', () => {
    expect(kinds(draft, [doc({ id: 'x', invoiceNumber: null }), doc({ id: 'y' })])).toEqual([['y', 'number'], ['x', 'date_and_amount']]);
  });
});

describe('the warning', () => {
  it('names the other document and points to it', () => {
    const [m] = findPurchaseDuplicates(doc({ id: 'new', status: 'draft' }), [doc()]);
    expect(duplicateWarning(m!)).toEqual({
      code: 'duplicate_invoice_number',
      message: 'Factuurnummer VH-2026-0042 van deze leverancier staat ook op een ander geboekt stuk (02-03-2026, EUR 121,00).',
      purchaseDocumentId: 'a',
    });
  });
  it('for the same date and amount asks to check', () => {
    const [m] = findPurchaseDuplicates(doc({ id: 'new', status: 'draft' }), [doc({ status: 'draft', invoiceNumber: null })]);
    const w = duplicateWarning(m!);
    expect(w).toMatchObject({ code: 'duplicate_date_amount', purchaseDocumentId: 'a' });
    expect(w.message).toMatch(/ander concept.*zonder factuurnummer.*Controleer/);
  });
});
